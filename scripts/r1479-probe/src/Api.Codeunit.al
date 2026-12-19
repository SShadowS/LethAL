namespace R1479.Probe;

using System.Environment;
using System.Integration;
using System.TestTools.TestRunner;

/// <summary>The probe's web service ("R1479Probe", OData V4 unbound actions, JSON in Text). The run shapes copy the control
/// app at master fcd7e50e8:
///   grouped (more than one method): extensions/lethal-control/src/RunMany.Codeunit.al RunAll (suite build :175-188, per
///     method Run flags, ProgressBegin, RunLine header|function, Mgt.RunTests, ProgressBetween, FnLine.Get)
///   single (one method): RunMethod.Codeunit.al (ProgressBegin first, RunOneMethod :100-176, RunAllTests, ProgressBetween)
///   suite name: always LC1, as production's per-session counter gives in a fresh session per call
///   the stop: StopSession on the op's recorded session id, then Commit (ControlState TryStopHungRun(At))
/// Differences, deliberate: one progress row per op id (production keys by attempt and opSeq, same effect), no lease
/// fencing, and every result read also returns the line's full message and stack.</summary>
codeunit 91585 "R1479 Probe API"
{
    var
        SingleTestResultsJson: Text;

    [ServiceEnabled]
    procedure RunCall(SuiteLetter: Text; MethodsCsv: Text; OpId: Integer) Result: Text
    var
        Methods: List of [Text];
        Method: Text;
        CodeunitId: Integer;
        Results: JsonArray;
        Obj: JsonObject;
    begin
        if OpId < 1 then
            Error('R1479 RunCall: opId must be >= 1.');
        if MethodsCsv = '' then
            Error('R1479 RunCall: methodsCsv is empty.');
        case SuiteLetter of
            'A':
                CodeunitId := Codeunit::"R1479 Tests A";
            'B':
                CodeunitId := Codeunit::"R1479 Tests B";
            else
                Error('R1479 RunCall: suiteLetter must be A or B, not %1.', SuiteLetter);
        end;
        foreach Method in MethodsCsv.Split(',') do
            Methods.Add(Method.Trim());

        if Methods.Count() = 1 then
            Results := RunSingle(CodeunitId, Methods.Get(1), OpId)
        else
            Results := RunGrouped(CodeunitId, Methods, OpId);

        Obj.Add('opId', OpId);
        Obj.Add('sessionId', SessionId());
        Obj.Add('path', Methods.Count() = 1 ? 'single' : 'grouped');
        Obj.Add('results', Results);
        if Methods.Count() = 1 then
            Obj.Add('testResultsJson', SingleTestResultsJson);
        Obj.Add('endedAt', Format(CurrentDateTime, 0, 9));
        Obj.WriteTo(Result);
    end;

    /// <summary>The probe's own installed identity, for each output file's banner (no extension list is read).</summary>
    [ServiceEnabled]
    procedure Version() Result: Text
    var
        Info: ModuleInfo;
        Obj: JsonObject;
    begin
        NavApp.GetCurrentModuleInfo(Info);
        Obj.Add('appId', Format(Info.Id));
        Obj.Add('name', Info.Name);
        Obj.Add('version', Format(Info.AppVersion));
        Obj.Add('sessionId', SessionId());
        Obj.WriteTo(Result);
    end;

    local procedure RunSingle(CodeunitId: Integer; MethodName: Text; OpId: Integer): JsonArray
    var
        Line: Record "Test Method Line";
        CodeunitLine: Record "Test Method Line";
        Mgt: Codeunit "Test Suite Mgt.";
        LogInMgt: Codeunit LogInManagement;
        ALTestSuite: Record "AL Test Suite";
        FnLineNo: Integer;
        Results: JsonArray;
    begin
        ProgressBegin(OpId, 1);
        BuildSuite(Mgt, ALTestSuite, CodeunitId);
        FnLineNo := FunctionLineNo(CodeunitId, MethodName);

        Line.Get(SuiteName(), FnLineNo);
        Line.Validate(Run, true);
        Line.Modify(true);

        Line.Reset();
        Line.SetRange("Test Suite", SuiteName());
        Line.FindFirst();
        WorkDate(LogInMgt.GetDefaultWorkDate());
        Mgt.RunAllTests(Line);
        ProgressBetween(OpId, 1);
        // Production's own read, FIRST (RunMethod.Codeunit.al :178-181): the codeunit line into TestResultsToJSON, which
        // may carry every function line of the codeunit. The probe's own line read comes after it.
        CodeunitLine.SetRange("Test Suite", SuiteName());
        CodeunitLine.SetRange("Line Type", CodeunitLine."Line Type"::Codeunit);
        CodeunitLine.FindFirst();
        SingleTestResultsJson := Mgt.TestResultsToJSON(CodeunitLine);
        Results.Add(LineResult(Mgt, FnLineNo));
        exit(Results);
    end;

    local procedure RunGrouped(CodeunitId: Integer; Methods: List of [Text]; OpId: Integer): JsonArray
    var
        Line: Record "Test Method Line";
        RunLine: Record "Test Method Line";
        Mgt: Codeunit "Test Suite Mgt.";
        LogInMgt: Codeunit LogInManagement;
        ALTestSuite: Record "AL Test Suite";
        FnLineNos: List of [Integer];
        HeaderLineNo: Integer;
        PrevFnLineNo: Integer;
        I: Integer;
        Results: JsonArray;
    begin
        BuildSuite(Mgt, ALTestSuite, CodeunitId);
        for I := 1 to Methods.Count() do
            FnLineNos.Add(FunctionLineNo(CodeunitId, Methods.Get(I)));
        HeaderLineNo := HeaderLineNoOf(CodeunitId);

        for I := 1 to Methods.Count() do begin
            if PrevFnLineNo <> 0 then begin
                Line.Get(SuiteName(), PrevFnLineNo);
                Line.Validate(Run, false);
                Line.Modify(true);
            end;
            Line.Get(SuiteName(), FnLineNos.Get(I));
            Line.Validate(Run, true);
            Line.Modify(true);
            PrevFnLineNo := FnLineNos.Get(I);

            ProgressBegin(OpId, I);

            RunLine.Reset();
            RunLine.SetRange("Test Suite", SuiteName());
            RunLine.SetFilter("Line No.", '%1|%2', HeaderLineNo, FnLineNos.Get(I));
            RunLine.FindFirst();
            WorkDate(LogInMgt.GetDefaultWorkDate());
            Mgt.RunTests(RunLine, ALTestSuite);
            ProgressBetween(OpId, I);
            Results.Add(LineResult(Mgt, FnLineNos.Get(I)));
        end;
        exit(Results);
    end;

    local procedure SuiteName(): Code[10]
    begin
        exit('LC1');
    end;

    /// <summary>Delete-then-create on every call, as production does; then every function line Run=false.</summary>
    local procedure BuildSuite(var Mgt: Codeunit "Test Suite Mgt."; var ALTestSuite: Record "AL Test Suite"; CodeunitId: Integer)
    var
        Line: Record "Test Method Line";
        Name: Code[10];
    begin
        Name := SuiteName();
        if ALTestSuite.Get(Name) then
            ALTestSuite.Delete(true);
        Mgt.CreateTestSuite(Name);
        ALTestSuite.Get(SuiteName());
        Mgt.SelectTestMethodsByRange(ALTestSuite, Format(CodeunitId));

        Line.SetRange("Test Suite", SuiteName());
        Line.SetRange("Line Type", Line."Line Type"::"Function");
        if Line.FindSet() then
            repeat
                Line.Validate(Run, false);
                Line.Modify(true);
            until Line.Next() = 0;
    end;

    local procedure FunctionLineNo(CodeunitId: Integer; MethodName: Text): Integer
    var
        Line: Record "Test Method Line";
    begin
        Line.SetRange("Test Suite", SuiteName());
        Line.SetRange("Line Type", Line."Line Type"::"Function");
        Line.SetRange("Test Codeunit", CodeunitId);
        Line.SetRange(Name, MethodName);
        if Line.Count() <> 1 then
            Error('R1479: expected exactly one method %1 in codeunit %2, found %3', MethodName, CodeunitId, Line.Count());
        Line.FindFirst();
        exit(Line."Line No.");
    end;

    local procedure HeaderLineNoOf(CodeunitId: Integer): Integer
    var
        Header: Record "Test Method Line";
    begin
        Header.SetRange("Test Suite", SuiteName());
        Header.SetRange("Line Type", Header."Line Type"::Codeunit);
        Header.SetRange("Test Codeunit", CodeunitId);
        Header.FindFirst();
        exit(Header."Line No.");
    end;

    /// <summary>The function line as this session reads it right after the run: a plain Get, as RunMany reads FnLine.</summary>
    local procedure LineResult(var Mgt: Codeunit "Test Suite Mgt."; FnLineNo: Integer): JsonObject
    var
        FnLine: Record "Test Method Line";
    begin
        FnLine.Get(SuiteName(), FnLineNo);
        exit(LineJson(Mgt, FnLine));
    end;

    local procedure LineJson(var Mgt: Codeunit "Test Suite Mgt."; var FnLine: Record "Test Method Line"): JsonObject
    var
        Obj: JsonObject;
    begin
        Obj.Add('codeunit', FnLine."Test Codeunit");
        Obj.Add('method', FnLine.Name);
        Obj.Add('lineNo', FnLine."Line No.");
        Obj.Add('result', Format(FnLine.Result));
        Obj.Add('startTime', Format(FnLine."Start Time", 0, 9));
        Obj.Add('finishTime', Format(FnLine."Finish Time", 0, 9));
        if FnLine.Result = FnLine.Result::Failure then begin
            Obj.Add('message', Mgt.GetFullErrorMessage(FnLine));
            Obj.Add('stack', Mgt.GetErrorCallStack(FnLine));
        end;
        Obj.Add('readAt', Format(CurrentDateTime, 0, 9));
        exit(Obj);
    end;

    local procedure ProgressBegin(OpId: Integer; Index: Integer)
    var
        Progress: Record "R1479 Progress";
    begin
        Progress.LockTable();
        if not Progress.Get(OpId) then begin
            Progress.Init();
            Progress."Op Id" := OpId;
            Progress.Insert();
        end;
        Progress."Method Index" := Index;
        Progress."Session Id" := SessionId();
        Progress.State := Progress.State::running;
        Progress."Started At" := CurrentDateTime;
        Progress.Modify();
        Commit();
    end;

    local procedure ProgressBetween(OpId: Integer; Index: Integer)
    var
        Progress: Record "R1479 Progress";
    begin
        Progress.LockTable();
        if not Progress.Get(OpId) then
            Error('R1479 progress row missing at between, op %1', OpId);
        Progress.State := Progress.State::between;
        Progress."Last Completed Index" := Index;
        Progress."Between At" := CurrentDateTime;
        Progress.Modify();
        Commit();
    end;

    // ---------- reads from another session (ReadCommitted) -------------------------------------------------------------

    /// <summary>Every function line of suite LC1, with result, times, full message and stack, plus every progress row.</summary>
    [ServiceEnabled]
    procedure Lines() Result: Text
    var
        FnLine: Record "Test Method Line";
        Progress: Record "R1479 Progress";
        Mgt: Codeunit "Test Suite Mgt.";
        Arr: JsonArray;
        Rows: JsonArray;
        Row: JsonObject;
        Obj: JsonObject;
    begin
        FnLine.ReadIsolation := IsolationLevel::ReadCommitted;
        FnLine.SetRange("Test Suite", SuiteName());
        FnLine.SetRange("Line Type", FnLine."Line Type"::"Function");
        if FnLine.FindSet() then
            repeat
                Arr.Add(LineJson(Mgt, FnLine));
            until FnLine.Next() = 0;
        Progress.ReadIsolation := IsolationLevel::ReadCommitted;
        if Progress.FindSet() then
            repeat
                Clear(Row);
                Row.Add('opId', Progress."Op Id");
                Row.Add('index', Progress."Method Index");
                Row.Add('sessionId', Progress."Session Id");
                Row.Add('state', Format(Progress.State));
                Row.Add('startedAt', Format(Progress."Started At", 0, 9));
                Row.Add('betweenAt', Format(Progress."Between At", 0, 9));
                Row.Add('lastCompleted', Progress."Last Completed Index");
                Rows.Add(Row);
            until Progress.Next() = 0;
        Obj.Add('lines', Arr);
        Obj.Add('progress', Rows);
        Obj.Add('readAt', Format(CurrentDateTime, 0, 9));
        Obj.Add('sessionId', SessionId());
        Obj.WriteTo(Result);
    end;

    // ---------- the stop, flags, cleanup ----------------------------------------------------------------------------

    /// <summary>Stops op OpId's recorded session if its row reads `running` at MethodIndex; otherwise refuses (an answer).</summary>
    [ServiceEnabled]
    procedure StopOp(OpId: Integer; MethodIndex: Integer) Result: Text
    var
        Progress: Record "R1479 Progress";
        Obj: JsonObject;
        Sid: Integer;
    begin
        Progress.LockTable();
        if not Progress.Get(OpId) then
            Obj.Add('refusal', 'no-row')
        else
            if (Progress.State <> Progress.State::running) or (Progress."Method Index" <> MethodIndex) then
                Obj.Add('refusal', StrSubstNo('row reads %1 at %2', Format(Progress.State), Progress."Method Index"))
            else
                if Progress."Session Id" <= 0 then
                    Obj.Add('refusal', 'no-session')
                else begin
                    Sid := Progress."Session Id";
                    StopSession(Sid, StrSubstNo('R1479 probe: op %1 method %2 stopped', OpId, MethodIndex));
                    Obj.Add('stoppedSessionId', Sid);
                end;
        Commit();
        Obj.Add('at', Format(CurrentDateTime, 0, 9));
        Obj.WriteTo(Result);
    end;

    [ServiceEnabled]
    procedure SetFlag(FlagName: Text; FlagValue: BigInteger) Result: Text
    var
        Flag: Record "R1479 Flag";
        Obj: JsonObject;
    begin
        if not Flag.Get(CopyStr(FlagName, 1, 30)) then begin
            Flag.Init();
            Flag.Name := CopyStr(FlagName, 1, 30);
            Flag.Insert();
        end;
        Flag."Value" := FlagValue;
        Flag."Set At" := CurrentDateTime;
        Flag.Modify();
        Commit();
        Obj.Add('name', Flag.Name);
        Obj.Add('value', Flag."Value");
        Obj.Add('setAt', Format(Flag."Set At", 0, 9));
        Obj.WriteTo(Result);
    end;

    /// <summary>Deletes the probe's own rows (flags, progress). Never the suite: the next RunCall recreates it.</summary>
    [ServiceEnabled]
    procedure ClearAll() Result: Text
    var
        Flag: Record "R1479 Flag";
        Progress: Record "R1479 Progress";
    begin
        Flag.DeleteAll();
        Progress.DeleteAll();
        Commit();
        Result := '{"cleared":true}';
    end;
}

/// <summary>Registers "R1479Probe" as a web service (.claude/skills/al-probe).</summary>
codeunit 91586 "R1479 Probe Install"
{
    Subtype = Install;

    trigger OnInstallAppPerCompany()
    var
        Tws: Record "Tenant Web Service";
    begin
        if Tws.Get(Tws."Object Type"::Codeunit, 'R1479Probe') then
            exit;
        Tws.Init();
        Tws."Object Type" := Tws."Object Type"::Codeunit;
        Tws."Object ID" := Codeunit::"R1479 Probe API";
        Tws."Service Name" := 'R1479Probe';
        Tws.Published := true;
        Tws.Insert(true);
    end;
}
