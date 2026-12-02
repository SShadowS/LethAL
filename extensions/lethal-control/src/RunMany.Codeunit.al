namespace LethAL.Control;

using System.Environment;
using System.TestTools.CodeCoverage;
using System.TestTools.TestRunner;
using System.Tooling;

/// <summary>
/// R198: phase 2 of a `RunMutantMany` op. A LOOP over the requested methods, one CODEUNIT.Run of
/// the test codeunit per method under the STOCK runner, in REQUEST order, behind this ONE
/// catchable boundary: a raise anywhere inside (a platform concurrency raise on a write, a missing
/// progress row) is caught by the caller's `if not Runner.Run()` so phase 3 still runs and the op
/// is never stranded.
///
/// Every method is its own CODEUNIT.Run of the test codeunit, so isolation, the test codeunit's
/// OnRun, its globals and its RequiredTestIsolation are exactly today's. MEASURED
/// (`scripts/r198-group-runner-probe/`, E1 vs E7): grouping methods under one suite run leaks one
/// method's writes into the next; this loop does not.
///
/// R206 §4 (docs/superpowers/specs/2026-09-03-r206-warm-confirmation.md): the loop no longer
/// delegates to "LC Run Method". It builds ONE suite per call (delete, create, one
/// SelectTestMethodsByRange per distinct codeunit), resolves every requested (codeunitId, method)
/// PAIR to its function line before anything runs, and per method flips two Run flags, positions a
/// record on the codeunit header line filtered to `header|function`, and runs it through
/// `Test Suite Mgt.RunTests` rather than `RunAllTests` (which Resets to the whole suite). The
/// result is read back OFF THE FUNCTION LINE RECORD (`method` from `Name`, never from the request:
/// the client's inner-method check compares that value with its request, and a request echo would
/// turn the check into a comparison of the request with itself). Run 3 on hosted SQL spent ~330 ms
/// per method rebuilding a suite and serialising every line; this is the cut.
///
/// Two named invariants the loop implements itself now that it no longer delegates, both pinned by
/// `packages/runner/tests/control-app-source.test.ts`:
///   PROGRESS_BETWEEN_FIRST: `ProgressBetween` is the FIRST statement after `RunTests` returns,
///     before the function line is re-read, before any CalcFields on the error BLOBs, before the
///     JSON is built. R204's after-408 narrowing reads `lastCompletedIndex`; anything placed
///     between the run's return and that write widens its false-kill branch.
///   LOOP_READS_LEASE_ONLY: after each `between` Commit, a plain Get of the marker (IsOwnRunActive)
///     in a fresh transaction; start nothing once the op is no longer ours.
///
/// Three terminations, always named in the answer (`endedBy`: complete | failure | cap), and
/// `ranCount` is the number of entries, at least 1: method 1 ALWAYS starts (the client never asks
/// for a method whose budget cannot fit the ceiling); from method 2 on, a method is started only
/// if `elapsed + budget + grace` fits inside the ceiling, so a stop for it can still land inside
/// the call (the cap bounds STARTS; only TryStopHungRunAt ends a running method).
///
/// A request that does not RESOLVE (a pair matching zero or several function lines, or two pairs
/// resolving to one line) is refused as a whole BEFORE any method runs: `Unresolved()` is true,
/// `UnresolvedReason()` names the pair and the count, and the caller answers the call-level status
/// `suite-unresolved`, which the client routes to a session abort with these words (a test app that
/// does not resolve is not a per-mutant fact).
/// </summary>
codeunit 91012 "LC Run Many"
{
    var
        FenceAttemptId: Text;
        FenceOpSeq: BigInteger;
        MethodsJson: Text;
        StopAtFirstFailure: Boolean;
        RequestCeilingMs: Integer;
        StopGraceMs: Integer;
        ResultsJson: Text;
        Displaced: Boolean;
        SuiteUnresolved: Boolean;
        SuiteUnresolvedReason: Text;
        CollectCoverage: Boolean;
        CoverageObjectIdFilter: Text;

    trigger OnRun()
    begin
        ResultsJson := RunAll();
    end;

    procedure SetRequest(AttemptId: Text; OpSeq: BigInteger; NewMethodsJson: Text; NewStopAtFirstFailure: Boolean; NewRequestCeilingMs: Integer; NewStopGraceMs: Integer)
    begin
        FenceAttemptId := AttemptId;
        FenceOpSeq := OpSeq;
        MethodsJson := NewMethodsJson;
        StopAtFirstFailure := NewStopAtFirstFailure;
        RequestCeilingMs := NewRequestCeilingMs;
        StopGraceMs := NewStopGraceMs;
        ResultsJson := '';
        Displaced := false;
        SuiteUnresolved := false;
        SuiteUnresolvedReason := '';
        CollectCoverage := false;
        CoverageObjectIdFilter := '';
    end;

    /// <summary>PR-590 (PR-585 spec §5): collect Code Coverage PER METHOD in this call (`RunMutantManyWithCoverage`).
    /// Called after SetRequest, which resets it. `ObjectIdFilter` is the artifact's own id ranges, as for
    /// `RunMutantWithCoverage`; the action refuses an empty one BEFORE phase 1 claims (R58), never here, so a refusal
    /// cannot strand a claimed marker.</summary>
    procedure SetCoverage(ObjectIdFilter: Text)
    begin
        CollectCoverage := true;
        CoverageObjectIdFilter := ObjectIdFilter;
    end;

    /// <summary>{endedBy, ranCount, methods: [{index, codeunitId, method, lineNo, sessionId,
    /// codeunitResults, durationMs}]}, meaningful only when Run() returned true and Unresolved()
    /// is false.</summary>
    procedure Results(): Text
    begin
        exit(ResultsJson);
    end;

    /// <summary>True when the loop found the marker no longer its own and stopped starting
    /// methods. Phase 3 will refuse; the caller reports that refusal, never these results.</summary>
    procedure WasDisplaced(): Boolean
    begin
        exit(Displaced);
    end;

    /// <summary>R206 §4 item 1: true when a requested pair did not resolve to exactly one function
    /// line, or two pairs resolved to one. Nothing ran. The caller answers `suite-unresolved`.</summary>
    procedure Unresolved(): Boolean
    begin
        exit(SuiteUnresolved);
    end;

    procedure UnresolvedReason(): Text
    begin
        exit(SuiteUnresolvedReason);
    end;

    local procedure RunAll(): Text
    var
        State: Codeunit "LC Control State";
        Mgt: Codeunit "Test Suite Mgt.";
        ALTestSuite: Record "AL Test Suite";
        Line: Record "Test Method Line";
        RunLine: Record "Test Method Line";
        FnLine: Record "Test Method Line";
        Methods: JsonArray;
        Entry: JsonToken;
        EntryObj: JsonObject;
        Out: JsonObject;
        Ran: JsonArray;
        One: JsonObject;
        SuiteName: Code[10];
        EndedBy: Text;
        Index: Integer;
        CodeunitId: Integer;
        MethodName: Text;
        BudgetMs: Integer;
        T0: DateTime;
        TStart: DateTime;
        Elapsed: Duration;
        OutText: Text;
        Count: Integer;
        Result: Integer;
        FnLineNos: List of [Integer];
        HeaderLineNos: List of [Integer];
        HeaderNames: List of [Text];
        FnLineNo: Integer;
        PrevFnLineNo: Integer;
        HeaderLineNo: Integer;
        I: Integer;
        LogInMgt: Codeunit LogInManagement;
        StartWorkDate: Date;
        CodeCoverageMgt: Codeunit "Code Coverage Mgt.";
        Sentinel: Codeunit "LC Coverage Sentinel";
    begin
        if FenceAttemptId = '' then
            Error('LC Run Many: SetRequest was not called with a fence; the loop runs only inside a claimed op.');
        if not Methods.ReadFrom(MethodsJson) then
            Error('LC Run Many: testMethods is not a JSON array: %1', CopyStr(MethodsJson, 1, 200));
        Count := Methods.Count();
        if Count = 0 then
            Error('LC Run Many: testMethods is empty; a call that runs nothing is a caller-contract violation, not an empty answer.');

        // Build the suite ONCE per call (R206 §4 item 1), then resolve every pair before any method
        // runs. `NextSuiteName` restarts per session, so the name recurs across calls and each call
        // cleans the previous one's rows.
        SuiteName := State.NextSuiteName();
        if ALTestSuite.Get(SuiteName) then
            ALTestSuite.Delete(true);
        Mgt.CreateTestSuite(SuiteName);
        ALTestSuite.Get(SuiteName);
        SelectDistinctCodeunits(Mgt, ALTestSuite, Methods);

        Line.SetRange("Test Suite", SuiteName);
        Line.SetRange("Line Type", Line."Line Type"::"Function");
        if Line.FindSet() then
            repeat
                Line.Validate(Run, false);
                Line.Modify(true);
            until Line.Next() = 0;

        if not ResolvePairs(SuiteName, Methods, FnLineNos, HeaderLineNos, HeaderNames) then
            exit('');

        // R1127 (PR-180): the start WorkDate a client session gets at login, BaseApp's own rule (in a demo company the last
        // G/L posting date; otherwise the session's WorkDate unchanged). Computed once per call, set before each method.
        StartWorkDate := LogInMgt.GetDefaultWorkDate();

        T0 := CurrentDateTime;
        EndedBy := 'complete';
        PrevFnLineNo := 0;
        I := 0;
        foreach Entry in Methods do begin
            I += 1;
            EntryObj := Entry.AsObject();
            Index := ReadInt(EntryObj, 'index');
            CodeunitId := ReadInt(EntryObj, 'codeunitId');
            MethodName := ReadText(EntryObj, 'method');
            BudgetMs := ReadInt(EntryObj, 'budgetMs');
            if Index <> I then
                Error('LC Run Many: testMethods must be numbered 1..N in order; entry %1 carries index %2.', I, Index);
            FnLineNo := FnLineNos.Get(I);
            HeaderLineNo := HeaderLineNos.Get(I);

            if Index >= 2 then begin
                // Headroom cap: never start a method whose budget plus the stop's grace cannot be
                // spent inside the ceiling. Method 1 is exempt (the client sends an unfittable
                // method alone through RunMutant, which has no ceiling).
                Elapsed := CurrentDateTime - T0;
                if Elapsed + BudgetMs + StopGraceMs > RequestCeilingMs then begin
                    EndedBy := 'cap';
                    break;
                end;
                // LOOP_READS_LEASE_ONLY: after the previous method's `between` Commit, in a fresh
                // transaction, a plain Get. Start nothing once the op is no longer ours.
                if not State.IsOwnRunActive(FenceAttemptId, FenceOpSeq) then begin
                    Displaced := true;
                    EndedBy := 'cap';
                    break;
                end;
            end;

            // Two Run-flag updates per method: the previous function line off, this one on. Every
            // other line has been false since the suite was built (a second guard behind the
            // runner's own line filter below).
            if PrevFnLineNo <> 0 then begin
                Line.Get(SuiteName, PrevFnLineNo);
                Line.Validate(Run, false);
                Line.Modify(true);
            end;
            Line.Get(SuiteName, FnLineNo);
            Line.Validate(Run, true);
            Line.Modify(true);
            PrevFnLineNo := FnLineNo;

            // The progress row's `running` write, inside this boundary (a raise here is caught by
            // the caller, so phase 3 still runs), own Commit.
            State.ProgressBegin(FenceAttemptId, FenceOpSeq, Index, CodeunitId, MethodName);

            // PR-590: per-method coverage. The table is CLEARED before each Start ("Code Coverage Mgt.".Clear, its own
            // DeleteAll), so each method's rows are its own whether or not a Start resets it (its baseline subtraction
            // suggests it may not). Coverage already running here, not started by this call, is refused: its table
            // could not be trusted (review delta NIT). The sentinel is touched at BOTH ends of the window, so its code
            // lines read exactly 2 hits only when recording was on from start to end AND the table held nothing older
            // (review M1; AddMethodCoverage). The control app's own lines recorded in the window are outside the filter.
            if CollectCoverage then begin
                if CodeCoverageMgt.Running() then
                    Error('LC Run Many: Code Coverage is already running in this session, not started by this call; per-method rows would not be this method''s own.');
                CodeCoverageMgt.Clear();
                CodeCoverageMgt.StartApplicationCoverage();
                Sentinel.Touch();
            end;

            // Position the record on the codeunit header line, filtered to exactly the header and
            // this function line. Runner 130450 copies this record in OnRun BEFORE TestRunnerMgt
            // widens its own copy, so PlatformBeforeTestRun admits exactly this function; and
            // `TestRunnerMgt.RunTests` ranges on the record's CURRENT "Test Suite" value, so an
            // unpositioned record would silently run nothing (R206 §4 item 2).
            RunLine.Reset();
            RunLine.SetRange("Test Suite", SuiteName);
            RunLine.SetFilter("Line No.", '%1|%2', HeaderLineNo, FnLineNo);
            RunLine.FindFirst();
            // R1127: the runner's Initialize stores the WorkDate set here and restores it after the codeunit (130453),
            // so this is the date the method starts from.
            WorkDate(StartWorkDate);
            TStart := CurrentDateTime;
            State.ResetObservedActive();
            State.NoteTestMethodRun();
            Mgt.RunTests(RunLine, ALTestSuite);
            // PROGRESS_BETWEEN_FIRST (R198): the very next statement after the run returns.
            State.ProgressBetween(FenceAttemptId, FenceOpSeq, Index);
            if CollectCoverage then begin
                Sentinel.Touch();
                CodeCoverageMgt.StopApplicationCoverage();
            end;

            // Read the result back off the FUNCTION line record (R206 §4 item 3). The codeunit
            // header line's Result is never read: under suite reuse UpdateCodeunitLine scans every
            // function line of the codeunit, earlier methods' results included.
            FnLine.Get(SuiteName, FnLineNo);
            Result := FnLine.Result;

            Clear(One);
            One.Add('index', Index);
            One.Add('codeunitId', CodeunitId);
            One.Add('method', MethodName);
            One.Add('lineNo', FnLineNo);
            One.Add('sessionId', SessionId());
            One.Add('workDate', Format(StartWorkDate, 0, 9));
            One.Add('codeunitResults', FunctionLineResults(Mgt, FnLine, CodeunitId, HeaderNames.Get(I)));
            One.Add('durationMs', DurationMs(CurrentDateTime - TStart));
            One.Add('observedActive', State.AttestationObservedActive());
            if CollectCoverage then
                AddMethodCoverage(One);
            Ran.Add(One);

            if StopAtFirstFailure and (Result <> 2) then begin
                EndedBy := 'failure';
                break;
            end;
        end;

        Out.Add('endedBy', EndedBy);
        Out.Add('ranCount', Ran.Count());
        // PR-590 (PR-585 spec §3.1, delta M2): the server's own elapsed time for the call, from T0 (the time between
        // methods included, which a sum of durationMs misses). A client reads it for the cap-edge deviation check.
        Out.Add('elapsedMs', DurationMs(CurrentDateTime - T0));
        Out.Add('methods', Ran);
        Out.WriteTo(OutText);
        exit(OutText);
    end;

    /// <summary>PR-590: this method's Code Coverage rows, as `RunMutantWithCoverage`'s `coverage` array
    /// ({objectType, objectId, lineNo, hits}, hits > 0 only), restricted to the artifact's filter. The sentinel's own
    /// rows are read through the same filter (it is added to it) and reported as `coverageSentinel`, never as rows. A
    /// method with `coverageSentinel` false had no recording: its rows prove nothing, and the client gives that replay
    /// no evidence. `coverageScannedRows`/`coverageEmittedRows` say how much the filter kept (empty-vs-empty).</summary>
    local procedure AddMethodCoverage(var One: JsonObject)
    var
        CodeCoverage: Record "Code Coverage";
        Arr: JsonArray;
        Row: JsonObject;
        SentinelId: Integer;
        SentinelHit: Boolean;
        SentinelBad: Boolean;
        SentinelMaxHits: Integer;
        Scanned: Integer;
        Emitted: Integer;
    begin
        SentinelId := Codeunit::"LC Coverage Sentinel";
        CodeCoverage.SetFilter("Object ID", StrSubstNo('%1|%2', CoverageObjectIdFilter, SentinelId));
        if CodeCoverage.FindSet() then
            repeat
                Scanned += 1;
                if (CodeCoverage."Object Type" = CodeCoverage."Object Type"::Codeunit) and (CodeCoverage."Object ID" = SentinelId) then begin
                    // Exactly 2 on EVERY code line, a 0 included: one touch at each end of this method's window. 1 =
                    // recording stopped inside the window; more = the table kept an earlier method's hits. Object and
                    // function rows are not judged (their hit counts are not per statement).
                    if CodeCoverage."Line Type" = CodeCoverage."Line Type"::Code then begin
                        if CodeCoverage."No. of Hits" = 2 then begin
                            if not SentinelBad then
                                SentinelHit := true;
                        end else begin
                            SentinelBad := true;
                            SentinelHit := false;
                        end;
                        if CodeCoverage."No. of Hits" > SentinelMaxHits then
                            SentinelMaxHits := CodeCoverage."No. of Hits";
                    end;
                end else
                    if CodeCoverage."No. of Hits" > 0 then begin
                        Clear(Row);
                        Row.Add('objectType', CodeCoverage."Object Type");
                        Row.Add('objectId', CodeCoverage."Object ID");
                        Row.Add('lineNo', CodeCoverage."Line No.");
                        Row.Add('hits', CodeCoverage."No. of Hits");
                        Arr.Add(Row);
                        Emitted += 1;
                    end;
            until CodeCoverage.Next() = 0;
        One.Add('coverage', Arr);
        One.Add('coverageSentinel', SentinelHit);
        One.Add('coverageSentinelHits', SentinelMaxHits);
        One.Add('coverageScannedRows', Scanned);
        One.Add('coverageEmittedRows', Emitted);
    end;

    /// <summary>One SelectTestMethodsByRange per DISTINCT codeunit in the request, in first-seen
    /// order. Selecting a codeunit twice would insert its lines twice.</summary>
    local procedure SelectDistinctCodeunits(var Mgt: Codeunit "Test Suite Mgt."; var ALTestSuite: Record "AL Test Suite"; Methods: JsonArray)
    var
        Entry: JsonToken;
        Seen: List of [Integer];
        CodeunitId: Integer;
    begin
        foreach Entry in Methods do begin
            CodeunitId := ReadInt(Entry.AsObject(), 'codeunitId');
            if not Seen.Contains(CodeunitId) then begin
                Seen.Add(CodeunitId);
                Mgt.SelectTestMethodsByRange(ALTestSuite, Format(CodeunitId));
            end;
        end;
    end;

    /// <summary>R206 §4 item 1: resolve every requested (codeunitId, method) PAIR to its function
    /// line and its codeunit header line, keyed on BOTH fields (two test codeunits sharing a method
    /// name is ordinary in a BC test app). A pair matching zero or several lines, or two pairs
    /// matching one line, sets Unresolved with a reason naming the pair and the count, and the
    /// caller refuses the whole call before any method runs. Returns false on refusal.</summary>
    local procedure ResolvePairs(SuiteName: Code[10]; Methods: JsonArray; var FnLineNos: List of [Integer]; var HeaderLineNos: List of [Integer]; var HeaderNames: List of [Text]): Boolean
    var
        Line: Record "Test Method Line";
        Header: Record "Test Method Line";
        Entry: JsonToken;
        EntryObj: JsonObject;
        CodeunitId: Integer;
        MethodName: Text;
        MatchCount: Integer;
        Position: Integer;
        Earlier: Integer;
    begin
        foreach Entry in Methods do begin
            Position += 1;
            EntryObj := Entry.AsObject();
            CodeunitId := ReadInt(EntryObj, 'codeunitId');
            MethodName := ReadText(EntryObj, 'method');

            Line.Reset();
            Line.SetRange("Test Suite", SuiteName);
            Line.SetRange("Line Type", Line."Line Type"::"Function");
            Line.SetRange("Test Codeunit", CodeunitId);
            Line.SetRange(Name, MethodName);
            MatchCount := Line.Count();
            if MatchCount <> 1 then begin
                SuiteUnresolved := true;
                SuiteUnresolvedReason := StrSubstNo('expected exactly one method %1 in codeunit %2, found %3', MethodName, CodeunitId, MatchCount);
                exit(false);
            end;
            Line.FindFirst();
            if FnLineNos.Contains(Line."Line No.") then begin
                Earlier := FnLineNos.IndexOf(Line."Line No.");
                SuiteUnresolved := true;
                SuiteUnresolvedReason := StrSubstNo('entries %1 and %2 (%3.%4) resolve to the same function line %5', Earlier, Position, CodeunitId, MethodName, Line."Line No.");
                exit(false);
            end;
            FnLineNos.Add(Line."Line No.");

            Header.Reset();
            Header.SetRange("Test Suite", SuiteName);
            Header.SetRange("Line Type", Header."Line Type"::Codeunit);
            Header.SetRange("Test Codeunit", CodeunitId);
            if not Header.FindFirst() then begin
                SuiteUnresolved := true;
                SuiteUnresolvedReason := StrSubstNo('no codeunit header line for codeunit %1 (entry %2, %3)', CodeunitId, Position, MethodName);
                exit(false);
            end;
            HeaderLineNos.Add(Header."Line No.");
            HeaderNames.Add(Header.Name);
        end;
        exit(true);
    end;

    /// <summary>The per-method `codeunitResults` in the shape the client reads off
    /// `TestResultsToJSON`'s answer: {name, codeUnit, testResults: [{method, startTime, finishTime,
    /// result, message?, stackTrace?}]}, one line, every value READ OFF THE FUNCTION LINE RECORD,
    /// with the stack trace's `\`→`;` and `"` stripping copied from TestResultsToJSON so R121's
    /// screen sees byte-identical text. The AllObj/installed-app keys and the codeunit-level result
    /// are not produced: the client reads none of them, and the queries behind them were part of
    /// the per-method cost this rewrite removes.</summary>
    local procedure FunctionLineResults(var Mgt: Codeunit "Test Suite Mgt."; var FnLine: Record "Test Method Line"; CodeunitId: Integer; HeaderName: Text): JsonObject
    var
        CodeunitResult: JsonObject;
        TestResults: JsonArray;
        TestResult: JsonObject;
        ResultInteger: Integer;
        ConvertedText: Text;
    begin
        CodeunitResult.Add('name', HeaderName);
        CodeunitResult.Add('codeUnit', CodeunitId);
        TestResult.Add('method', FnLine.Name);
        TestResult.Add('startTime', FnLine."Start Time");
        TestResult.Add('finishTime', FnLine."Finish Time");
        ResultInteger := FnLine.Result;
        TestResult.Add('result', ResultInteger);
        if FnLine.Result = FnLine.Result::Failure then begin
            TestResult.Add('message', Mgt.GetFullErrorMessage(FnLine));
            ConvertedText := Mgt.GetErrorCallStack(FnLine);
            ConvertedText := ConvertedText.Replace('\', ';');
            ConvertedText := ConvertedText.Replace('"', '');
            TestResult.Add('stackTrace', ConvertedText);
        end;
        TestResults.Add(TestResult);
        CodeunitResult.Add('testResults', TestResults);
        exit(CodeunitResult);
    end;

    local procedure ReadInt(Obj: JsonObject; KeyName: Text): Integer
    var
        Tok: JsonToken;
    begin
        if not Obj.Get(KeyName, Tok) then
            Error('LC Run Many: testMethods entry lacks "%1".', KeyName);
        exit(Tok.AsValue().AsInteger());
    end;

    local procedure ReadText(Obj: JsonObject; KeyName: Text): Text
    var
        Tok: JsonToken;
    begin
        if not Obj.Get(KeyName, Tok) then
            Error('LC Run Many: testMethods entry lacks "%1".', KeyName);
        exit(Tok.AsValue().AsText());
    end;

    local procedure DurationMs(Elapsed: Duration): Integer
    begin
        exit(Elapsed div 1);
    end;
}
