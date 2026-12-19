namespace R1479.Probe;

/// <summary>One progress row per op, keyed by the op as production's LC Op Progress is (attempt, opSeq), so op N's late
/// writes can never land on op N+1's row. "Between At" is the commit time of the `between` write.</summary>
table 91580 "R1479 Progress"
{
    DataClassification = SystemMetadata;
    // A test runs under the runner's restricted permissions; without this the read refuses (smoke P0, 1.0.0.2).
    InherentPermissions = RIMD;

    fields
    {
        field(1; "Op Id"; Integer) { }
        field(2; "Method Index"; Integer) { }
        field(3; "Session Id"; Integer) { }
        field(4; State; Option)
        {
            OptionMembers = running,between;
        }
        field(5; "Started At"; DateTime) { }
        field(6; "Between At"; DateTime) { }
        field(7; "Last Completed Index"; Integer) { }
    }

    keys
    {
        key(PK; "Op Id") { Clustered = true; }
    }
}

/// <summary>Named numbers the driver sets before an op starts (committed), read by a test at its start.</summary>
table 91581 "R1479 Flag"
{
    DataClassification = SystemMetadata;
    InherentPermissions = RIMD;

    fields
    {
        field(1; Name; Code[30]) { }
        field(2; "Value"; BigInteger) { }
        field(3; "Set At"; DateTime) { }
    }

    keys
    {
        key(PK; Name) { Clustered = true; }
    }
}
