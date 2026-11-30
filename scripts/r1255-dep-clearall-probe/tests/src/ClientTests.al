// R1255 probe (invented): the caller supplies the handler the library's client keeps. The handler keeps its own
// counter and holds a global of a SingleInstance codeunit (as every codeunit a mutation tool instruments holds its
// SingleInstance selector). The library then calls ClearAll on its client. The test reports what it reads afterwards.
codeunit 91810 "PZD Single"
{
    SingleInstance = true;

    var
        Counter: Integer;

    procedure Bump(): Integer
    begin
        Counter += 1;
        exit(Counter);
    end;

    procedure Value(): Integer
    begin
        exit(Counter);
    end;
}

codeunit 91811 "PZD Test Handler" implements "PZD Handler"
{
    var
        Single: Codeunit "PZD Single";
        Sent: Integer;

    procedure Send(): Integer
    begin
        Sent += 1;
        exit(Single.Bump());
    end;

    procedure SentCount(): Integer
    begin
        exit(Sent);
    end;
}

codeunit 91812 "PZD Client Tests"
{
    Subtype = Test;

    [Test]
    procedure ClearAllOfAClientHoldingTheCallersHandler()
    var
        Client: Codeunit "PZD Client";
        Handler: Codeunit "PZD Test Handler";
        Single: Codeunit "PZD Single";
    begin
        Client.Initialize(Handler);
        if Client.Send() = 0 then;
        if Client.Send() = 0 then;
        Client.Reset();
        // Read through the caller's own variable after the library's ClearAll.
        Error('MEASURED handler sent=%1 single=%2 client calls=%3', Handler.SentCount(), Single.Value(), Client.CallCount());
    end;

    [Test]
    procedure ControlWithoutClearAll()
    var
        Client: Codeunit "PZD Client";
        Handler: Codeunit "PZD Test Handler";
        Single: Codeunit "PZD Single";
    begin
        Client.Initialize(Handler);
        if Client.Send() = 0 then;
        if Client.Send() = 0 then;
        Error('MEASURED handler sent=%1 single=%2 client calls=%3', Handler.SentCount(), Single.Value(), Client.CallCount());
    end;
}
