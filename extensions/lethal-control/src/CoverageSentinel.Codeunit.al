namespace LethAL.Control;

/// <summary>
/// PR-590 (PR-585 spec §5, review S5/M3): the per-method coverage sentinel of `RunMutantManyWithCoverage`. "LC Run
/// Many" calls `Touch` right after it starts Code Coverage for a method, and the coverage filter always includes this
/// codeunit, so EVERY method's coverage must show a hit here. A method whose rows lack it had no coverage recording, and
/// its empty or partial rows must never read as "this test ran none of the target" (empty-vs-empty). It cannot be the
/// instrumented selector's latch: that codeunit is SingleInstance and loads once per session, so methods 2 and later
/// of a warm call would never hit it.
/// </summary>
codeunit 91018 "LC Coverage Sentinel"
{
    Access = Internal;

    procedure Touch(): Integer
    var
        Mark: Integer;
    begin
        Mark := 1;
        exit(Mark);
    end;
}
