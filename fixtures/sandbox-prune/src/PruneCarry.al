codeunit 75102 "Prune Carry"
{
    // SC's carrier: session state only (no table, no company data, spec r7). It survives into the next test of the
    // same call and is gone in a new session (step 0's measurement on bc1).
    SingleInstance = true;

    var
        Value: Integer;

    procedure Put(V: Integer)
    begin
        Value := V;
    end;

    procedure Read(): Integer
    begin
        exit(Value);
    end;
}
