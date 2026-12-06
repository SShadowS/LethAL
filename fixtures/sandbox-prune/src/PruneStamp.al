codeunit 75103 "Prune Stamp"
{
    // SC, the session carry (spec section 6): only P1Stamp reaches the Mode = 1 body, which leaves 8 in Prune Carry;
    // P2Read, which never reaches it, fails on any other non-zero value it finds there in the same call. The Mode = 2
    // body is reached by no test (U).

    procedure Stamp(Mode: Integer)
    var
        Carry: Codeunit "Prune Carry";
        V: Integer;
    begin
        if Mode = 1 then begin
            V := 7;
            V := V + 1;
            Carry.Put(V);
        end;
        if Mode = 2 then begin
            Carry.Put(5);
        end;
    end;
}
