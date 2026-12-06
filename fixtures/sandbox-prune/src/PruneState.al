codeunit 75101 "Prune State"
{
    SingleInstance = true;

    var
        Armed: Boolean;

    procedure Arm()
    begin
        Armed := true;
    end;

    procedure IsArmed(): Boolean
    begin
        exit(Armed);
    end;
}
