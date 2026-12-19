namespace R703.PartB;

using System.Environment;
using System.TestTools.TestRunner;

/// <summary>The probe's web service ("R703Probe", OData V4 unbound actions, JSON in Text). It reproduces the control app's
/// call shapes so the measured reads are the production ones:
///   grouped (more than one method): extensions/lethal-control/src/RunMany.Codeunit.al RunAll (:175-290)
///   single (one method):            extensions/lethal-control/src/RunMethod.Codeunit.al RunOneMethod / OnRun (:47, :176)
///   progress rows:                  ControlState.Codeunit.al ProgressBegin (:938-975), ProgressBetween (:978-989)
///   the stop:                       ControlState.Codeunit.al TryStopHungRunAt (:1372-1442)
/// Every wait is bounded (Util.WaitForFlag, at most 60 s). Cross-session reads use ReadCommitted.</summary>
codeunit 91502 "R703 Probe API"
{
    var
        AttemptIdTxt: Label 'R703', Locked = true;
        OpSeqVal: BigInteger;

    // ---------- what the production suite name does -------------------------------------------------------------

    /// <summary>What a production-shaped per-session counter yields for THIS call: the name, the counter and the session id.
    /// Called twice in a row from the driver: a name of LC1 both times means each web-service call is a fresh session (or a
    /// fresh SingleInstance), so production's name is always LC1.</summary>
    [ServiceEnabled]
    procedure SuiteNameNow() Result: Text
    var
        State: Codeunit "R703 Probe State";
        Obj: JsonObject;
    begin
        Obj.Add('suite', Format(State.NextSuiteName()));
        Obj.Add('counter', State.Counter());
        Obj.Add('sessionId', SessionId());
        Obj.WriteTo(Result);
    end;

    // ---------- the run -----------------------------------------------------------------------------------------

    /// <summary>The production-shaped call. One method: the single path (RunMethod). More than one: the grouped path (RunMany).
    /// SuiteName blank takes the counter's name. KeepSuite true skips the delete-then-create (a stricter variant that leaves
    /// an earlier call's lines in place; production does NOT do this). PauseAfterRun true waits, polling flag "resume" (60 s
    /// ceiling), after RunTests and BEFORE the `between` write.</summary>
    [ServiceEnabled]
    procedure RunCall(MethodsCsv: Text; PauseAfterRun: Boolean; SuiteNameText: Text; KeepSuite: Boolean) Result: Text
    var
        State: Codeunit "R703 Probe State";
        Methods: List of [Text];
        Method: Text;
        SuiteName: Code[10];
        Results: JsonArray;
        Obj: JsonObject;
    begin
        OpSeqVal := 1;
        if MethodsCsv = '' then
            Error('R703 RunCall: methodsCsv is empty.');
        foreach Method in MethodsCsv.Split(',') do
            Methods.Add(Method.Trim());
        if SuiteNameText = '' then
            SuiteName := State.NextSuiteName()
        else
            SuiteName := CopyStr(SuiteNameText, 1, 10);
        EnsureLease();
        LogSuite(SuiteName);

        if Methods.Count() = 1 then
            Results := RunSingle(SuiteName, Methods.Get(1), PauseAfterRun, KeepSuite)
        else
            Results := RunGrouped(SuiteName, Methods, PauseAfterRun, KeepSuite);

        Obj.Add('suite', Format(SuiteName));
        Obj.Add('sessionId', SessionId());
        Obj.Add('path', Methods.Count() = 1 ? 'single' : 'grouped');
        Obj.Add('results', Results);
        Obj.WriteTo(Result);
    end;

    /// <summary>RunMethod shape: ProgressBegin FIRST (RunMethod OnRun :47), then the suite is built and ONE method's Run flag
    /// set, then RunAllTests on the first line, then ProgressBetween as the first statement after it returns (:176).</summary>
    local procedure RunSingle(SuiteName: Code[10]; MethodName: Text; PauseAfterRun: Boolean; KeepSuite: Boolean): JsonArray
    var
        Line: Record "Test Method Line";
        Mgt: Codeunit "Test Suite Mgt.";
        Util: Codeunit "R703 Util";
        LogInMgt: Codeunit LogInManagement;
        ALTestSuite: Record "AL Test Suite";
        FnLineNo: Integer;
        Results: JsonArray;
    begin
        ProgressBegin(SuiteName, 1, Codeunit::"R703 Probe Tests", MethodName);
        BuildSuite(Mgt, ALTestSuite, SuiteName, KeepSuite);
        FnLineNo := FunctionLineNo(SuiteName, MethodName);

        Line.Get(SuiteName, FnLineNo);
        Line.Validate(Run, true);
        Line.Modify(true);

        Line.Reset();
        Line.SetRange("Test Suite", SuiteName);
        Line.FindFirst();
        WorkDate(LogInMgt.GetDefaultWorkDate());
        Mgt.RunAllTests(Line);
        // The real code writes `between` HERE, the first statement after the run. The pause is the probe's only addition.
        if PauseAfterRun then
            Util.WaitForFlag('resume', 60000);
        ProgressBetween(1);
        Results.Add(LineResult(SuiteName, FnLineNo));
        exit(Results);
    end;

    /// <summary>RunMany shape: one suite per call, delete-then-create, every function line Run=false, per method the previous
    /// line off and this one on, ProgressBegin, RunLine filtered header|function, Mgt.RunTests(RunLine, ALTestSuite), then
    /// ProgressBetween.</summary>
    local procedure RunGrouped(SuiteName: Code[10]; Methods: List of [Text]; PauseAfterRun: Boolean; KeepSuite: Boolean): JsonArray
    var
        Line: Record "Test Method Line";
        RunLine: Record "Test Method Line";
        Mgt: Codeunit "Test Suite Mgt.";
        Util: Codeunit "R703 Util";
        LogInMgt: Codeunit LogInManagement;
        ALTestSuite: Record "AL Test Suite";
        FnLineNos: List of [Integer];
        HeaderLineNo: Integer;
        PrevFnLineNo: Integer;
        I: Integer;
        Results: JsonArray;
    begin
        BuildSuite(Mgt, ALTestSuite, SuiteName, KeepSuite);
        for I := 1 to Methods.Count() do
            FnLineNos.Add(FunctionLineNo(SuiteName, Methods.Get(I)));
        HeaderLineNo := HeaderLineNoOf(SuiteName);

        for I := 1 to Methods.Count() do begin
            if PrevFnLineNo <> 0 then begin
                Line.Get(SuiteName, PrevFnLineNo);
                Line.Validate(Run, false);
                Line.Modify(true);
            end;
            Line.Get(SuiteName, FnLineNos.Get(I));
            Line.Validate(Run, true);
            Line.Modify(true);
            PrevFnLineNo := FnLineNos.Get(I);

            ProgressBegin(SuiteName, I, Codeunit::"R703 Probe Tests", Methods.Get(I));

            RunLine.Reset();
            RunLine.SetRange("Test Suite", SuiteName);
            RunLine.SetFilter("Line No.", '%1|%2', HeaderLineNo, FnLineNos.Get(I));
            RunLine.FindFirst();
            WorkDate(LogInMgt.GetDefaultWorkDate());
            Mgt.RunTests(RunLine, ALTestSuite);
            // The pause is the window after the TARGET (the last method), not after every method: pausing after the
            // instant passes held the call before index k (A-k3, run 3, 11:16Z: "never showed a running row").
            if PauseAfterRun and (I = Methods.Count()) then
                Util.WaitForFlag('resume', 60000);
            ProgressBetween(I);
            Results.Add(LineResult(SuiteName, FnLineNos.Get(I)));
        end;
        exit(Results);
    end;

    /// <summary>Delete-then-create, as RunMany does (:178-185) and RunMethod does (:107-111), then every function line Run=false.
    /// KeepSuite reuses an existing suite as it stands (a variant; the lines are not re-selected).</summary>
    local procedure BuildSuite(var Mgt: Codeunit "Test Suite Mgt."; var ALTestSuite: Record "AL Test Suite"; SuiteName: Code[10]; KeepSuite: Boolean)
    var
        Line: Record "Test Method Line";
        Existed: Boolean;
    begin
        Existed := ALTestSuite.Get(SuiteName);
        if Existed and not KeepSuite then begin
            ALTestSuite.Delete(true);
            Existed := false;
        end;
        if not Existed then begin
            Mgt.CreateTestSuite(SuiteName);
            ALTestSuite.Get(SuiteName);
            Mgt.SelectTestMethodsByRange(ALTestSuite, Format(Codeunit::"R703 Probe Tests"));
        end else
            ALTestSuite.Get(SuiteName);

        Line.SetRange("Test Suite", SuiteName);
        Line.SetRange("Line Type", Line."Line Type"::"Function");
        if Line.FindSet() then
            repeat
                Line.Validate(Run, false);
                Line.Modify(true);
            until Line.Next() = 0;
    end;

    /// <summary>The ONE function line for a method, or an error naming the count (a caller-contract violation).</summary>
    local procedure FunctionLineNo(SuiteName: Code[10]; MethodName: Text): Integer
    var
        Line: Record "Test Method Line";
    begin
        Line.SetRange("Test Suite", SuiteName);
        Line.SetRange("Line Type", Line."Line Type"::"Function");
        Line.SetRange("Test Codeunit", Codeunit::"R703 Probe Tests");
        Line.SetRange(Name, MethodName);
        if Line.Count() <> 1 then
            Error('R703: expected exactly one method %1 in suite %2, found %3', MethodName, SuiteName, Line.Count());
        Line.FindFirst();
        exit(Line."Line No.");
    end;

    local procedure HeaderLineNoOf(SuiteName: Code[10]): Integer
    var
        Header: Record "Test Method Line";
    begin
        Header.SetRange("Test Suite", SuiteName);
        Header.SetRange("Line Type", Header."Line Type"::Codeunit);
        Header.SetRange("Test Codeunit", Codeunit::"R703 Probe Tests");
        Header.FindFirst();
        exit(Header."Line No.");
    end;

    /// <summary>The function line as this session sees it right after the run (a plain read, as RunMany reads FnLine).</summary>
    local procedure LineResult(SuiteName: Code[10]; FnLineNo: Integer): JsonObject
    var
        FnLine: Record "Test Method Line";
        Obj: JsonObject;
    begin
        FnLine.Get(SuiteName, FnLineNo);
        Obj.Add('method', FnLine.Name);
        Obj.Add('lineNo', FnLineNo);
        Obj.Add('result', Format(FnLine.Result));
        Obj.Add('startTime', Format(FnLine."Start Time", 0, 9));
        Obj.Add('finishTime', Format(FnLine."Finish Time", 0, 9));
        exit(Obj);
    end;

    // ---------- the progress row (ProgressBegin / ProgressBetween copies) ---------------------------------------------

    /// <summary>Copy of ControlState.ProgressBegin (:938-975) with the Suite Name field added. One difference, deliberate: an
    /// Index 1 write also resets "Last Completed Index" to 0, because the real row is created fresh by TryBeginRun and this
    /// probe has no such step (without it an earlier call's `between` would leak into this call's row).</summary>
    local procedure ProgressBegin(SuiteName: Code[10]; Index: Integer; CodeunitId: Integer; MethodName: Text)
    var
        Progress: Record "R703 Progress";
        Token: Text;
        Existing: Boolean;
    begin
        Token := CopyStr(DelChr(Format(CreateGuid()), '=', '{}'), 1, 40);
        Existing := Progress.Get(AttemptIdTxt, OpSeqVal);
        if Existing then begin
            if (Index <> 1) and (Progress."Last Completed Index" <> Index - 1) then
                Error('R703 progress out of order: index %1, last completed %2', Index, Progress."Last Completed Index");
        end else begin
            if Index <> 1 then
                Error('R703 progress row missing at index %1', Index);
            Progress.Init();
            Progress."Attempt Id" := CopyStr(AttemptIdTxt, 1, MaxStrLen(Progress."Attempt Id"));
            Progress."Op Seq" := OpSeqVal;
        end;
        if Index = 1 then
            Progress."Last Completed Index" := 0;
        Progress."Method Index" := Index;
        Progress."Method Codeunit Id" := CodeunitId;
        Progress."Method Name" := CopyStr(MethodName, 1, MaxStrLen(Progress."Method Name"));
        Progress."Method Token" := CopyStr(Token, 1, MaxStrLen(Progress."Method Token"));
        Progress."Started At" := CurrentDateTime;
        Progress."Session Id" := SessionId();
        Progress.State := Progress.State::running;
        Progress."Suite Name" := SuiteName;
        if Existing then
            Progress.Modify()
        else
            Progress.Insert();
        Commit();
    end;

    /// <summary>Copy of ControlState.ProgressBetween (:978-989).</summary>
    local procedure ProgressBetween(Index: Integer)
    var
        Progress: Record "R703 Progress";
    begin
        if not Progress.Get(AttemptIdTxt, OpSeqVal) then
            Error('R703 progress row missing at between %1', Index);
        Progress."Last Completed Index" := Index;
        Progress.State := Progress.State::between;
        Progress.Modify();
        Commit();
    end;

    local procedure EnsureLease()
    var
        Lease: Record "R703 Lease";
    begin
        if Lease.Get('') then
            exit;
        Lease.Init();
        Lease."Key" := '';
        Lease.Insert();
        Commit();
    end;

    local procedure LogSuite(SuiteName: Code[10])
    var
        SuiteLog: Record "R703 Suite Log";
    begin
        if SuiteLog.Get(SuiteName) then
            exit;
        SuiteLog.Init();
        SuiteLog.Name := SuiteName;
        SuiteLog.Insert();
        Commit();
    end;

    // ---------- the cross-session read -------------------------------------------------------------------------------

    /// <summary>The read Part B would add to GetOperationStatus, from another session. ReadCommitted on the progress row and on
    /// Test Method Line; the line is resolved by (suite, codeunit, method); methodResult is present only when exactly ONE line
    /// matches and its Start Time is at or after the row's Started At. Also returns the raw count, both times, the raw result,
    /// the row's index, token and state, and how long the read itself took.</summary>
    [ServiceEnabled]
    procedure Status() Result: Text
    var
        Progress: Record "R703 Progress";
        Line: Record "Test Method Line";
        T0: DateTime;
        Obj: JsonObject;
        RowObj: JsonObject;
        LineObj: JsonObject;
        MatchCount: Integer;
        Fresh: Boolean;
        MethodResult: Text;
    begin
        OpSeqVal := 1;
        T0 := CurrentDateTime;
        Progress.ReadIsolation := IsolationLevel::ReadCommitted;
        if not Progress.Get(AttemptIdTxt, OpSeqVal) then begin
            Obj.Add('rowFound', false);
            Obj.Add('readMs', ElapsedMs(T0));
            Obj.WriteTo(Result);
            exit;
        end;
        RowObj.Add('index', Progress."Method Index");
        RowObj.Add('token', Progress."Method Token");
        RowObj.Add('state', Format(Progress.State));
        RowObj.Add('lastCompletedIndex', Progress."Last Completed Index");
        RowObj.Add('sessionId', Progress."Session Id");
        RowObj.Add('suite', Format(Progress."Suite Name"));
        RowObj.Add('method', Progress."Method Name");
        RowObj.Add('startedAt', Format(Progress."Started At", 0, 9));

        Line.ReadIsolation := IsolationLevel::ReadCommitted;
        Line.SetRange("Test Suite", Progress."Suite Name");
        Line.SetRange("Line Type", Line."Line Type"::"Function");
        Line.SetRange("Test Codeunit", Progress."Method Codeunit Id");
        Line.SetRange(Name, Progress."Method Name");
        MatchCount := Line.Count();
        LineObj.Add('count', MatchCount);
        if MatchCount = 1 then begin
            Line.FindFirst();
            Fresh := Line."Start Time" >= Progress."Started At";
            LineObj.Add('rawResult', Format(Line.Result));
            LineObj.Add('startTime', Format(Line."Start Time", 0, 9));
            LineObj.Add('finishTime', Format(Line."Finish Time", 0, 9));
            LineObj.Add('fresh', Fresh);
            if Fresh then
                case Line.Result of
                    Line.Result::Success:
                        MethodResult := 'Success';
                    Line.Result::Failure:
                        MethodResult := 'Failure';
                end;
        end;
        Obj.Add('rowFound', true);
        Obj.Add('row', RowObj);
        Obj.Add('line', LineObj);
        // Absent unless exactly one line AND a fresh Success or Failure: the field Part B would add.
        if MethodResult <> '' then
            Obj.Add('methodResult', MethodResult);
        Obj.Add('readMs', ElapsedMs(T0));
        Obj.WriteTo(Result);
    end;

    local procedure ElapsedMs(T0: DateTime): Integer
    begin
        exit((CurrentDateTime - T0) div 1);
    end;

    // ---------- the stop (TryStopHungRunAt ordering) ----------------------------------------------------------------

    /// <summary>The stopper. Lock order as TryStopHungRunAt (:1372-1442): the lease row first, then the progress row, refuse on
    /// a (index, token, state) mismatch, StopSession on the row's session id, modify the lease row, ONE Commit. The progress
    /// row's "Session Id" stands in for the lease's "Op Session Id" (the probe's lease has no such field). HoldMs (0 = none,
    /// ceiling 10 000) sleeps AFTER both locks and BEFORE StopSession, so arm A-lock can let the call's own `between` write
    /// run into the held progress lock; production has no such sleep.</summary>
    [ServiceEnabled]
    procedure StopAt(MethodIndex: Integer; MethodToken: Text; HoldMs: Integer) Result: Text
    var
        Lease: Record "R703 Lease";
        Progress: Record "R703 Progress";
        T0: DateTime;
        Obj: JsonObject;
        Stopped: Boolean;
        Refusal: Text;
        StoppedSessionId: Integer;
        RowIndex: Integer;
        RowState: Text;
    begin
        OpSeqVal := 1;
        T0 := CurrentDateTime;
        if (MethodIndex <= 0) or (MethodToken = '') then
            Error('R703 StopAt: index and token must name a method.');
        if HoldMs > 10000 then
            HoldMs := 10000;

        Lease.LockTable();
        if not Lease.Get('') then
            Error('R703 StopAt: lease row missing (RunCall creates it).');
        Progress.LockTable();
        if not Progress.Get(AttemptIdTxt, OpSeqVal) then
            Refusal := 'no-progress-row'
        else begin
            RowIndex := Progress."Method Index";
            RowState := Format(Progress.State);
            if (Progress."Method Index" <> MethodIndex) or (Progress."Method Token" <> MethodToken) or (Progress.State <> Progress.State::running) then
                Refusal := 'method-completed'
            else begin
                if HoldMs > 0 then
                    Sleep(HoldMs);
                StoppedSessionId := Progress."Session Id";
                StopSession(StoppedSessionId, StrSubstNo('R703 probe: method %1 stopped', MethodIndex));
                Lease."Stop Count" += 1;
                Lease.Modify();
                Commit();
                Stopped := true;
            end;
        end;
        Obj.Add('stopped', Stopped);
        Obj.Add('refusal', Refusal);
        Obj.Add('stoppedSessionId', StoppedSessionId);
        Obj.Add('rowIndex', RowIndex);
        Obj.Add('rowState', RowState);
        Obj.Add('elapsedMs', ElapsedMs(T0));
        Obj.WriteTo(Result);
    end;

    // ---------- helpers for the driver ------------------------------------------------------------------------------

    [ServiceEnabled]
    procedure SetFlag(FlagName: Text; FlagValue: Text) Result: Text
    var
        Flag: Record "R703 Flag";
        Parsed: BigInteger;
    begin
        if not Evaluate(Parsed, FlagValue) then
            Error('R703 SetFlag: "%1" is not a number.', FlagValue);
        if Flag.Get(CopyStr(FlagName, 1, 30)) then begin
            Flag."Value" := Parsed;
            Flag.Modify();
        end else begin
            Flag.Init();
            Flag.Name := CopyStr(FlagName, 1, 30);
            Flag."Value" := Parsed;
            Flag.Insert();
        end;
        Commit();
        Result := StrSubstNo('%1=%2', FlagName, Parsed);
    end;

    /// <summary>Deletes the probe's rows (progress, lease, flags) and every suite this probe created.</summary>
    [ServiceEnabled]
    procedure ClearAll() Result: Text
    var
        Progress: Record "R703 Progress";
        Lease: Record "R703 Lease";
        Flag: Record "R703 Flag";
        SuiteLog: Record "R703 Suite Log";
        ALTestSuite: Record "AL Test Suite";
        Suites: Integer;
    begin
        Progress.DeleteAll();
        Lease.DeleteAll();
        Flag.DeleteAll();
        if SuiteLog.FindSet() then
            repeat
                if ALTestSuite.Get(SuiteLog.Name) then begin
                    ALTestSuite.Delete(true);
                    Suites += 1;
                end;
            until SuiteLog.Next() = 0;
        SuiteLog.DeleteAll();
        Commit();
        Result := StrSubstNo('cleared; suites deleted: %1', Suites);
    end;

    /// <summary>Whether a session is gone from "Active Session", plus the census that says whether the table can see sessions at
    /// all (selfVisible is this call's own session). A blind table would read "gone" for a live session, so the driver treats
    /// selfVisible=false as a rejected read.</summary>
    [ServiceEnabled]
    procedure SessionGone(TargetSessionId: Integer) Result: Text
    var
        Session: Record "Active Session";
        Obj: JsonObject;
        Visible: Boolean;
        SelfVisible: Boolean;
    begin
        Session.SetRange("Session ID", TargetSessionId);
        Visible := not Session.IsEmpty();
        Session.SetRange("Session ID", SessionId());
        SelfVisible := not Session.IsEmpty();
        Session.Reset();
        Obj.Add('gone', not Visible);
        Obj.Add('selfVisible', SelfVisible);
        Obj.Add('total', Session.Count());
        Obj.WriteTo(Result);
    end;

    /// <summary>Runs one method to a COMMITTED Success or Failure line under SuiteName in THIS session (no progress row, no
    /// pause), for the earlier call of S1, S2 and S3. Errors unless the line reads Expected, so a seed that did not take is
    /// never mistaken for one.</summary>
    [ServiceEnabled]
    procedure SeedStale(SuiteNameText: Text; MethodName: Text; Expected: Text) Result: Text
    var
        Line: Record "Test Method Line";
        Mgt: Codeunit "Test Suite Mgt.";
        ALTestSuite: Record "AL Test Suite";
        SuiteName: Code[10];
        FnLineNo: Integer;
        Got: Text;
        Obj: JsonObject;
    begin
        SuiteName := CopyStr(SuiteNameText, 1, 10);
        LogSuite(SuiteName);
        BuildSuite(Mgt, ALTestSuite, SuiteName, false);
        FnLineNo := FunctionLineNo(SuiteName, MethodName);
        Line.Get(SuiteName, FnLineNo);
        Line.Validate(Run, true);
        Line.Modify(true);
        Line.Reset();
        Line.SetRange("Test Suite", SuiteName);
        Line.FindFirst();
        Mgt.RunAllTests(Line);
        Line.Get(SuiteName, FnLineNo);
        Got := Format(Line.Result);
        if Got <> Expected then
            Error('R703 SeedStale: expected %1 but the line reads %2', Expected, Got);
        Obj := LineResult(SuiteName, FnLineNo);
        Obj.Add('sessionId', SessionId());
        Obj.WriteTo(Result);
    end;
}
