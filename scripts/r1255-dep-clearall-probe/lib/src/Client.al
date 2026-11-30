// R1255 probe (invented): a library client that keeps a caller-supplied handler in a global and clears itself with
// ClearAll, the shape System Application's Rest Client has (its owner keeps the caller's Http Client Handler).
interface "PZD Handler"
{
    procedure Send(): Integer;
}

codeunit 91800 "PZD Client"
{
    var
        Handler: Interface "PZD Handler";
        Calls: Integer;

    procedure Initialize(NewHandler: Interface "PZD Handler")
    begin
        Handler := NewHandler;
    end;

    procedure Send(): Integer
    begin
        Calls += 1;
        exit(Handler.Send());
    end;

    procedure Reset()
    begin
        ClearAll();
    end;

    procedure CallCount(): Integer
    begin
        exit(Calls);
    end;
}
