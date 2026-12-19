namespace R703.PartB;

/// <summary>Mirror of extensions/lethal-control/src/OpProgress.Table.al (LC Op Progress, table 91011) plus the one
/// field Part B adds, "Suite Name". Same key, same fields, same State options.</summary>
table 91500 "R703 Progress"
{
    DataClassification = SystemMetadata;
    DataPerCompany = false;
    InherentPermissions = RIMD;

    fields
    {
        field(1; "Attempt Id"; Text[64]) { }
        field(2; "Op Seq"; BigInteger) { }
        field(3; "Method Index"; Integer) { }
        field(4; "Method Codeunit Id"; Integer) { }
        field(5; "Method Name"; Text[128]) { }
        field(6; "Method Token"; Text[40]) { }
        field(7; "Started At"; DateTime) { }
        field(8; "Last Completed Index"; Integer) { }
        field(9; "Session Id"; Integer) { }
        field(10; State; Option)
        {
            OptionMembers = running,between,done;
        }
        // The Part B addition.
        field(11; "Suite Name"; Code[10]) { }
    }

    keys
    {
        key(PK; "Attempt Id", "Op Seq") { Clustered = true; }
    }
}

/// <summary>One row, only to be locked first and modified last, in the stopper's order (the control app's "LC Lease").</summary>
table 91501 "R703 Lease"
{
    DataClassification = SystemMetadata;
    DataPerCompany = false;
    InherentPermissions = RIMD;

    fields
    {
        field(1; "Key"; Code[10]) { }
        field(2; "Stop Count"; Integer) { }
    }

    keys
    {
        key(PK; "Key") { Clustered = true; }
    }
}

/// <summary>Driver-to-test signals (go, resume, hangms, hangfail, cpums, fixedn).</summary>
table 91502 "R703 Flag"
{
    DataClassification = SystemMetadata;
    DataPerCompany = false;
    InherentPermissions = RIMD;

    fields
    {
        field(1; Name; Code[30]) { }
        field(2; "Value"; BigInteger) { }
    }

    keys
    {
        key(PK; Name) { Clustered = true; }
    }
}

/// <summary>Every suite name this probe created, so ClearAll deletes only its own suites.</summary>
table 91503 "R703 Suite Log"
{
    DataClassification = SystemMetadata;
    DataPerCompany = false;
    InherentPermissions = RIMD;

    fields
    {
        field(1; Name; Code[10]) { }
    }

    keys
    {
        key(PK; Name) { Clustered = true; }
    }
}
