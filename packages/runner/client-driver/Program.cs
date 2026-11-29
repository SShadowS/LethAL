// PR-479 client-driver: drives ONE client-mode test op through a /cs ClientSession (BC client library, .NET 8).
// Spec: docs/superpowers/specs/2026-11-28-pr479a-bcdev-client-driver.md (amendments 1 and 2). Round 2 builds it; no server has run it yet.
//
// Protocol. stdin line 1 is ONE JSON command:
//   { configPath, webClientBaseUrl, company, codeunitId, methods: [declared method names, in order], attemptId, opSeq,
//     suiteName?, tenant?, diagnostic?: true (repeater state to stderr), deadlines?: { openSeconds, stepSeconds, testSeconds, goSeconds },
//     collectCoverage?: true (absent or false: nothing is collected; PR-511 amendment 3 item 1) }
// PR-511 amendment 4 item 1: EVERY op sets page 130455's CCTrackAllSessions, CCTrackingType and CCMap before `ready` and reads each
// back (No/3/2 when collecting, No/0/0 otherwise; they persist on the suite record, so no op inherits another's). A mismatch is
// a named refusal. The values found BEFORE the set are reported in the `readback` detail as coverageSettingsFound.
// mode: "restore" + restore: {trackAllSessions, trackingType, ccMap} (amendment 4 item 2): opens page 130455, selects the suite, sets
// the three values, reads them back, reports `readback` and closes. No op, no bind, no codeunit.
// The found values are sent first in their own `settings-found` line (before any Set), then again in `readback`.
// checkStartingSuite: true (the run's FIRST op only; addendum item 7): the suite's first viewport is read as it stands, BEFORE the
// codeunit range is set (setting it rebuilds the lines). A visible line with Run = false is the refusal
// client-default-suite-has-disabled-tests, before anything is bound.
// collectCoverage: then ClearCodeCoverage and ONE GetCodeCoverage must give an empty CCResultsCSVText and CCInfo "Done." (the stale-row
// control), else a named refusal. After "All tests executed." and before page 130455 closes, GetCodeCoverage is called until
// CCInfo is "Done." (at most declared + 1 calls); the `ran` detail carries coverage: [{info, text}]. A download failure is
// coverageError: {name, message} in the same detail and NEVER skips End (amendment 3 item 7).
// Later stdin lines are the TypeScript side's go signals: {"go":"bind"}, {"go":"end"}, {"go":"close"}.
// stdout: JSON lines {step, ok, ms, detail}. Steps: opened, settings-found, readback, ready, bound, ran, ended, closed, and error (ok=false,
// detail {error: <name>, message}). stderr: first-chance exceptions and library events by name (R1240); never the login.
// Order: open -> `opened` -> page 130455 sets + every read-back (form stays open) -> `readback`, `ready` -> wait go:bind
// -> bind (page 91015, closed) -> re-check range/runner/company on 130455 -> run -> `ran` -> wait go:end
// -> End (ONLY if "All tests executed." was seen) -> `ended` -> wait go:close -> close -> `closed`.
// A refusal before `ready` happens with no op bound, so it cannot wedge the server.
// Any failure or passed deadline, or any exit before "All tests executed.", closes WITHOUT End.
// The login comes from the bcdev section of the config FILE (username, password); never argv or env; never printed.
using System.Diagnostics;
using System.Net;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.Dynamics.Framework.UI.Client;
using Microsoft.Dynamics.Framework.UI.Client.Interactions;

// --self-test: asserts on the pure helpers, no server, no stdin. Exit 0 all pass, 1 any fail.
if (args.Contains("--self-test")) return SelfTest.Run();

var sw = Stopwatch.StartNew();
void Out(string step, bool ok, object detail = null)
{
    var o = new Dictionary<string, object> { ["step"] = step, ["ok"] = ok, ["ms"] = sw.ElapsedMilliseconds };
    if (detail != null) o["detail"] = detail;
    Console.Out.WriteLine(JsonSerializer.Serialize(o));
    Console.Out.Flush();
}
void Log(string s) => Console.Error.WriteLine($"{DateTime.UtcNow:HH:mm:ss.fff} {s}");

// A named refusal or failure; the name is what the TypeScript side maps to an error class.
// Exit codes: 0 ok, 3 refusal, 4 deadline, 5 config/command, 6 session error, 7 stdin closed early.
var exitCode = 0;
// The suite's coverage values as found (set once page 130455 is read). An error step carries them, so a refusal AFTER this
// op set its own values (a read-back mismatch) still tells the TypeScript side what to restore.
object foundSettings = null;
void Fail(string name, string message, int code)
{
    if (exitCode == 0) exitCode = code;
    Out("error", false, foundSettings == null ? new { error = name, message, coverageSettingsFound = (object)null } : new { error = name, message, coverageSettingsFound = foundSettings });
}

// stdin: line 1 is the command, the rest are go signals, read on a background task into a channel.
var stdin = Channel.CreateUnbounded<string>();
_ = Task.Run(async () =>
{
    string line;
    while ((line = await Console.In.ReadLineAsync()) != null) stdin.Writer.TryWrite(line);
    stdin.Writer.TryComplete();
});
async Task<string> NextLine(TimeSpan limit, string what)
{
    using var cts = new CancellationTokenSource(limit);
    try { return await stdin.Reader.ReadAsync(cts.Token); }
    catch (OperationCanceledException) { throw new DriverFailure("deadline", $"{what}: no input within {limit.TotalSeconds}s", 4); }
    catch (ChannelClosedException) { throw new DriverFailure("stdin-closed", $"{what}: stdin closed before the go", 7); }
}

JsonElement cmd;
try { cmd = JsonDocument.Parse(await NextLine(TimeSpan.FromSeconds(30), "command")).RootElement; }
catch (Exception e) { Fail("bad-command", e.Message, 5); return exitCode; }

string S(string k) => cmd.TryGetProperty(k, out var v) && v.ValueKind != JsonValueKind.Null ? (v.ValueKind == JsonValueKind.String ? v.GetString() : v.ToString()) : null;
double Dl(string k, double d) => cmd.TryGetProperty("deadlines", out var ds) && ds.TryGetProperty(k, out var v) ? v.GetDouble() : d;

string baseUrl, company, codeunitId, attemptId, opSeq, suite, tenant;
List<string> declared;
bool diagnostic, collect, restoreMode, checkStartingSuite;
(string TrackAll, string TrackingType, string Map) restoreTo = default;
TimeSpan openDl, stepDl, testDl, goDl;
NetworkCredential cred;
try
{
    baseUrl = S("webClientBaseUrl") ?? throw new ArgumentException("webClientBaseUrl");
    company = S("company") ?? throw new ArgumentException("company");
    restoreMode = S("mode") == "restore";
    codeunitId = restoreMode ? "" : S("codeunitId") ?? throw new ArgumentException("codeunitId");
    attemptId = restoreMode ? "" : S("attemptId") ?? throw new ArgumentException("attemptId");
    opSeq = restoreMode ? "" : S("opSeq") ?? throw new ArgumentException("opSeq");
    suite = S("suiteName") ?? "DEFAULT";
    tenant = S("tenant") ?? "default";
    diagnostic = cmd.TryGetProperty("diagnostic", out var dg) && dg.ValueKind == JsonValueKind.True;
    // Only an explicit true collects coverage (amendment 3 item 1); a missing or false flag collects nothing.
    collect = cmd.TryGetProperty("collectCoverage", out var cc) && cc.ValueKind == JsonValueKind.True;
    checkStartingSuite = cmd.TryGetProperty("checkStartingSuite", out var css) && css.ValueKind == JsonValueKind.True;
    if (restoreMode)
    {
        declared = new List<string>();
        var rs = cmd.TryGetProperty("restore", out var rj) ? rj : throw new ArgumentException("restore");
        string R(string k) => rs.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : throw new ArgumentException($"restore.{k}");
        restoreTo = (R("trackAllSessions"), R("trackingType"), R("ccMap"));
    }
    else
    {
        declared = cmd.TryGetProperty("methods", out var ms) && ms.ValueKind == JsonValueKind.Array
            ? ms.EnumerateArray().Select(x => x.GetString()).ToList()
            : throw new ArgumentException("methods");
        if (declared.Count == 0) throw new ArgumentException("methods is empty");
    }
    openDl = TimeSpan.FromSeconds(Dl("openSeconds", 30));
    stepDl = TimeSpan.FromSeconds(Dl("stepSeconds", 30));
    testDl = TimeSpan.FromSeconds(Dl("testSeconds", 540));
    goDl = TimeSpan.FromSeconds(Dl("goSeconds", 120));
    var cfgPath = S("configPath") ?? throw new ArgumentException("configPath");
    var bc = JsonDocument.Parse(File.ReadAllText(cfgPath)).RootElement.GetProperty("bcdev");
    if (bc.TryGetProperty("credentialsEnv", out _)) throw new DriverFailure("config-login-missing", "credentialsEnv is refused for the driver; the config file needs username and password", 5);
    if (!bc.TryGetProperty("username", out var u) || !bc.TryGetProperty("password", out var p) || u.GetString() is not { Length: > 0 } || p.GetString() is not { Length: > 0 })
        throw new DriverFailure("config-login-missing", "the config's bcdev section has no username and password", 5);
    cred = new NetworkCredential(u.GetString(), p.GetString());
}
catch (DriverFailure e) { Fail(e.Name, e.Message, e.Code); return exitCode; }
catch (Exception e) { Fail("bad-command", $"{e.GetType().Name}: {e.Message}", 5); return exitCode; }

// R1240: the open fails silently (state stays Busy), so every wait has a hard deadline and swallowed exceptions are logged.
AppDomain.CurrentDomain.FirstChanceException += (_, e) => Log($"first-chance {e.Exception.GetType().FullName}: {e.Exception.Message}");
TaskScheduler.UnobservedTaskException += (_, e) => Log($"unobserved {e.Exception.GetBaseException().GetType().FullName}: {e.Exception.GetBaseException().Message}");

// The company: ClientSessionParameters has NO company property (reflected below). The session is opened with a
// `company=` query on the /cs URL beside tenant. MEASURED LATER on bcwin that the query selects the company; until then
// the page 130455 CurrentCompanyName read-back is the fail-closed guard.
var companyProps = typeof(ClientSessionParameters).GetProperties().Where(x => x.Name.Contains("Company", StringComparison.OrdinalIgnoreCase)).Select(x => x.Name).ToList();
var url = $"{baseUrl.TrimEnd('/')}/cs?tenant={Uri.EscapeDataString(tenant)}&company={Uri.EscapeDataString(company)}";

var http = new JsonHttpClient(new Uri(url), cred, AuthenticationScheme.UserNamePassword);
var session = new ClientSession(http, new NonDispatcher(), new TimerFactory<TaskTimer>());
ClientLogicalForm lastForm = null;
session.CommunicationError += (_, e) => Log($"event CommunicationError: {e.Exception?.GetType().FullName}: {e.Exception?.Message}");
session.UnhandledException += (_, e) => Log($"event UnhandledException: {e.Exception?.GetType().FullName}: {e.Exception?.Message}");
session.InvalidCredentialsError += (_, _) => Log("event InvalidCredentialsError");
session.MessageToShow += (_, e) => Log($"event MessageToShow: {e.Message}");
session.DialogToShow += (_, e) => Log($"event DialogToShow: {e.DialogToShow?.MainCaption} / {e.DialogToShow?.ControlIdentifier}");
session.FormToShow += (_, e) => { lastForm = e.FormToShow; Log($"event FormToShow: {e.FormToShow?.MainCaption}"); };

async Task Settle(Task t, TimeSpan limit, string what)
{
    var end = DateTime.UtcNow + limit;
    if (t != null && await Task.WhenAny(t, Task.Delay(limit)) != t) throw new DriverFailure("deadline", $"{what}: task not done in {limit.TotalSeconds}s (state {session.State})", 4);
    if (t != null && t.IsFaulted) throw new DriverFailure("session-error", $"{what}: {t.Exception.GetBaseException().GetType().Name}: {t.Exception.GetBaseException().Message}", 6);
    while (session.State != ClientSessionState.Ready)
    {
        if (session.State is ClientSessionState.InError or ClientSessionState.TimedOut or ClientSessionState.Closed)
            throw new DriverFailure("session-error", $"{what}: session state {session.State}: {session.LastException?.Message}", 6);
        if (DateTime.UtcNow > end) throw new DriverFailure("deadline", $"{what}: state still {session.State} after {limit.TotalSeconds}s", 4);
        await Task.Delay(50);
    }
}
Task Do(ClientInteraction i, string what, TimeSpan? limit = null) => Settle(session.InvokeInteractionAsync(i), limit ?? stepDl, what);

async Task<ClientLogicalForm> OpenPage(int page)
{
    lastForm = null;
    await Do(new OpenFormInteraction { Page = page.ToString() }, $"open page {page}");
    var end = DateTime.UtcNow + stepDl;
    while (lastForm == null && DateTime.UtcNow < end) await Task.Delay(50);
    return lastForm ?? session.OpenedForms?.LastOrDefault() ?? throw new DriverFailure("deadline", $"page {page}: no FormToShow within {stepDl.TotalSeconds}s", 4);
}
// Sets CCTrackAllSessions, CCTrackingType and CCMap, then reads each back; a difference is `coverage-setting-mismatch`.
async Task SetCoverageSettings(ClientLogicalForm f, (string TrackAll, string TrackingType, string Map) want)
{
    await Set(f, "CCTrackAllSessions", want.TrackAll);
    await Set(f, "CCTrackingType", want.TrackingType);
    await Set(f, "CCMap", want.Map);
    var problem = Pure.CheckCoverageSettings(Find(f, "CCTrackAllSessions").StringValue, Find(f, "CCTrackingType").StringValue, Find(f, "CCMap").StringValue, want);
    if (problem != null) throw new DriverFailure(problem.Value.Name, problem.Value.Message, 3);
}
// One method-line row as read from the repeater (cell names as measured; a missing column is null).
Line ReadLine(ClientLogicalControl row)
{
    var cells = row.ContainedControls.ToList();
    string Cell(params string[] ns) => cells.FirstOrDefault(c => ns.Contains(c.Name) || ns.Contains(c.Caption))?.StringValue;
    return new Line(Cell("Test Codeunit", "Codeunit ID", "Codeunit No.") ?? "", Cell("Name"), Cell("Line Type"), Cell("Run"));
}
ClientLogicalControl Find(ClientLogicalForm f, string name) =>
    f.ContainedControls.FirstOrDefault(c => c.Name == name) ?? f.ContainedControls.FirstOrDefault(c => c.Caption == name)
    ?? throw new DriverFailure("control-missing", $"control '{name}' not on '{f.MainCaption}'", 3);
Task Set(ClientLogicalForm f, string name, string value) => Do(new SaveValueInteraction(Find(f, name), value), $"set {name}");
Task Act(ClientLogicalForm f, string name, TimeSpan? limit = null) => Do(new InvokeActionInteraction(Find(f, name)), $"action {name}", limit);
Task CloseForm(ClientLogicalForm f) => Do(new CloseFormInteraction(f), "close form");
string ReasonOf(ClientLogicalForm f) => f.ContainedControls.FirstOrDefault(c => c.Name == "Reason" || c.Caption == "Reason")?.StringValue ?? "<no Reason control>";
bool Yes(string s) => s != null && (s.Equals("Yes", StringComparison.OrdinalIgnoreCase) || s.Equals("true", StringComparison.OrdinalIgnoreCase));

async Task WaitGo(string go)
{
    var line = await NextLine(goDl, $"go:{go}");
    string got = null;
    try { got = JsonDocument.Parse(line).RootElement.GetProperty("go").GetString(); } catch { }
    if (got != go) throw new DriverFailure("unexpected-go", $"expected go:{go}, got {line}", 3);
}

(string Range, string Runner, string Company) CheckHeader(ClientLogicalForm f)
{
    var gotRange = Find(f, "TestCodeunitRangeFilter").StringValue;
    var gotRunner = Find(f, "TestRunnerCodeunitId").StringValue;
    var gotCompany = Find(f, "CurrentCompanyName").StringValue;
    if (gotRange != codeunitId) throw new DriverFailure("range-mismatch", $"codeunit range reads {gotRange}, wanted {codeunitId}", 3);
    if (gotRunner != "130450") throw new DriverFailure("runner-mismatch", $"runner id reads {gotRunner}, wanted 130450", 3);
    if (gotCompany != company) throw new DriverFailure("company-mismatch", $"CurrentCompanyName reads {gotCompany}, wanted {company}", 3);
    return (gotRange, gotRunner, gotCompany);
}

// diagnostic: true in the command prints the repeater's state at each load strategy to stderr as JSON.
void Diag(string point, ClientRepeaterControl rep)
{
    if (!diagnostic) return;
    var rows = rep.DefaultViewport.Select(r => r.ContainedControls.Select(c => new { name = c.Name, caption = c.Caption, value = c.StringValue }).ToList()).ToList();
    Log("diag " + JsonSerializer.Serialize(new { point, totalRowCount = rep.TotalRowCount, offset = rep.Offset, pageSize = rep.PageSize, viewportRows = rows.Count, rows }));
}

var allExecuted = false;
var ended = false;
try
{
    var p = new ClientSessionParameters { CultureId = "en-US", UICultureId = "en-US" };
    p.AdditionalSettings.Add("IncludeControlIdentifier", true);
    await Settle(session.OpenSessionAsync(p), openDl, "open session");
    Out("opened", true, new { state = session.State.ToString(), companyParameter = new { reflectedProperties = companyProps, via = "url-query", company } });

    // Page 130455: set, READ BACK everything, and keep the form open. All of it happens BEFORE any op exists, so a
    // refusal here closes the session with nothing bound (nothing to wedge).
    var f = await OpenPage(130455);
    await Set(f, "CurrentSuiteName", suite);
    // The suite's coverage values as the user left them (they persist on the suite record), BEFORE this op sets any.
    var found = new { trackAllSessions = Find(f, "CCTrackAllSessions").StringValue, trackingType = Find(f, "CCTrackingType").StringValue, ccMap = Find(f, "CCMap").StringValue };
    foundSettings = found;
    // Round 3b: in its OWN line, BEFORE any Set, so a later kill or timeout on the TypeScript side still has the values.
    Out("settings-found", true, new { coverageSettingsFound = found });
    if (restoreMode)
    {
        // Amendment 4 item 2: put the user's three values back, read each back, and close. Nothing is bound and no codeunit is set.
        await SetCoverageSettings(f, restoreTo);
        Out("readback", true, new { restored = true, coverageSettingsFound = found });
        return exitCode;
    }
    // Addendum item 7 (first op of the run only): DEFAULT's first viewport AS IT STANDS, before the range rebuilds the lines.
    if (checkStartingSuite)
    {
        // Fails closed (round 3b): no repeater is `control-missing`, never a silent skip.
        var startRep = f.ContainedControls.OfType<ClientRepeaterControl>().FirstOrDefault();
        var startProblem = Pure.CheckStartingSuite(startRep == null ? null : startRep.DefaultViewport.Select(r => ReadLine(r)).ToList(), suite);
        if (startProblem != null) throw new DriverFailure(startProblem.Value.Name, startProblem.Value.Message, 3);
    }
    await Set(f, "TestCodeunitRangeFilter", codeunitId);
    await Set(f, "TestRunnerCodeunitId", "130450");
    var (gotRange, gotRunner, gotCompany) = CheckHeader(f);

    // The method lines: a repeater whose rows carry cells "Name" and "Run" (and "Line Type", when present, to skip the
    // codeunit line). Cell names are unmeasured on BC 28.4: a missing column is a named refusal. Only the first viewport is read.
    var rep = f.ContainedControls.OfType<ClientRepeaterControl>().FirstOrDefault() ?? throw new DriverFailure("control-missing", "no repeater (method lines) on page 130455", 3);
    Diag("after-range", rep);
    var rows = rep.DefaultViewport.ToList();
    // The repeater may load lazily. Strategies, in order: (a) the viewport as it is; (b) Scroll when it is empty but
    // TotalRowCount > 0; (c) the page's Refresh action. Still empty: fall through to the refusal below.
    if (rows.Count == 0 && rep.TotalRowCount > 0)
    {
        try { await Settle(rep.Scroll(0, new ClientInteractionsOptions()), stepDl, "scroll method lines"); }
        catch (DriverFailure e) when (e.Name == "session-error") { Log($"scroll failed: {e.Message}"); }
        Diag("after-scroll", rep);
        rows = rep.DefaultViewport.ToList();
    }
    if (rows.Count == 0)
    {
        var refresh = f.ContainedControls.FirstOrDefault(c => c.Name == "Refresh" || c.Caption == "Refresh");
        if (refresh != null) await Do(new InvokeActionInteraction(refresh), "action Refresh");
        else Log("no Refresh action on page 130455");
        Diag("after-refresh", rep);
        rows = rep.DefaultViewport.ToList();
    }
    // Paging: the viewport holds PageSize rows (20 on bcwin; the codeunit there has 80 lines). Scroll until the collected
    // rows equal TotalRowCount, merging by identity so an overlap or a repeated page never double-counts. Whether Scroll's
    // argument is an absolute offset or a delta is unmeasured: the first call tries absolute and reads Offset back.
    // Amendment 6: the FIRST viewport only (page 130455's repeater cannot be paged reliably). The post-run join on the
    // TypeScript side is the full proof for a longer codeunit.
    var complete = rows.Count >= rep.TotalRowCount;
    var lines = new List<(string Name, bool Run)>();
    foreach (var row in rows.Select(ReadLine))
    {
        // Measured on bcwin (BC 28.4, 2026-11-28): the cell reads the option ORDINAL ("1" = Function, "0" = Codeunit).
        // Ordinal only: a caption would break on a translated BC. A missing column (null) keeps the row.
        if (row.LineType != null && !Pure.IsFunctionLine(row.LineType)) continue;
        var nm = row.Name ?? throw new DriverFailure("control-missing", "method line has no Name cell", 3);
        var run = row.Run ?? throw new DriverFailure("control-missing", "method line has no Run cell", 3);
        lines.Add((nm, Yes(run)));
    }
    var problem = Pure.CheckFirstViewport(lines, declared, complete);
    if (problem != null) throw new DriverFailure(problem.Value.Name, problem.Value.Message, 3);
    // Coverage settings, EVERY op (amendment 4 item 1), still BEFORE `ready`: nothing is bound, so a refusal here wedges nothing.
    // The settings persist on the suite record: collecting is No/3/2 (amendment 2 item 1), otherwise No/0/0, each read back.
    await SetCoverageSettings(f, collect ? ("No", "3", "2") : ("No", "0", "0"));
    Out("readback", true, new { range = gotRange, runner = gotRunner, company = gotCompany, methods = lines.Select(l => l.Name), complete, coverageSettingsFound = found });
    if (collect)
    {
        // The stale-row control: clear, then ONE download must be empty and say Done.
        await Act(f, "ClearCodeCoverage");
        await Act(f, "GetCodeCoverage");
        var staleProblem = Pure.CheckStaleControl(Find(f, "CCResultsCSVText").StringValue, Find(f, "CCInfo").StringValue);
        if (staleProblem != null) throw new DriverFailure(staleProblem.Value.Name, staleProblem.Value.Message, 3);
        Log("coverage settings read back and the stale-row control passed");
    }

    // Ready: the TypeScript side Activates, then sends go:bind.
    Out("ready", true);
    await WaitGo("bind");
    // PR-479 review S4: ONE total deadline for the op, from the bind to `ran`. testSeconds is the control's run bound
    // (its 600 s cap) minus 60 s, and it holds across the whole RunNextTest loop, not per call, so this deadline always
    // fires before the control's own bound.
    var opEnd = DateTime.UtcNow + testDl;

    // Bind through page 91015 (page 130455 stays open beside it): Bound = Yes and Reason empty, else refuse.
    var bf = await OpenPage(91015);
    await Set(bf, "Attempt Id", attemptId);
    await Set(bf, "Op Seq", opSeq);
    await Act(bf, "Bind");
    var bound = Find(bf, "Bound").StringValue;
    var reason = ReasonOf(bf);
    if (!Yes(bound) || reason != "") throw new DriverFailure("bind-refused", $"Bound={bound}, Reason={reason}", 3);
    Out("bound", true, new { bound, reason });
    await CloseForm(bf);

    // A sanity check of the LOCAL form state only (PR-479 review N1): the library's copy of page 130455's controls, which
    // the bind cannot change, so this cannot fail. It is NOT a server read.
    CheckHeader(f);

    await Act(f, "ClearTestResults");
    var results = new List<string>();
    while (true)
    {
        var left = opEnd - DateTime.UtcNow;
        if (left <= TimeSpan.Zero) throw new DriverFailure("deadline", $"no 'All tests executed.' within {testDl.TotalSeconds}s of the bind", 4);
        await Act(f, "RunNextTest", left);
        var json = Find(f, "TestResultJson").StringValue;
        if (json == "All tests executed.") { allExecuted = true; break; }
        if (!string.IsNullOrEmpty(json)) results.Add(json);
    }
    // Coverage (collectCoverage only): still on page 130455, before it closes. GetCodeCoverage until CCInfo is "Done."
    // (that chunk included), at most declared + 1 calls. A failure is recorded and NEVER skips End (amendment 3 item 7).
    var chunks = new List<object>();
    object coverageError = null;
    if (collect)
    {
        try
        {
            var cap = declared.Count + 1;
            var done = false;
            for (var n = 0; n < cap && !done; n++)
            {
                await Act(f, "GetCodeCoverage");
                var info = Find(f, "CCInfo").StringValue ?? "";
                var text = Find(f, "CCResultsCSVText").StringValue ?? "";
                chunks.Add(new { info, text });
                done = Pure.IsDoneInfo(info);
            }
            if (!done) throw new DriverFailure("coverage-over-cap", $"no 'Done.' within {cap} GetCodeCoverage call(s) (declared methods + 1)", 3);
        }
        catch (DriverFailure e) { coverageError = new { name = e.Name, message = e.Message }; }
        catch (Exception e) { coverageError = new { name = "session-error", message = $"{e.GetType().Name}: {e.Message}" }; }
    }
    var ranDetail = new Dictionary<string, object> { ["results"] = results };
    if (collect)
    {
        ranDetail["coverage"] = chunks;
        if (coverageError != null) ranDetail["coverageError"] = coverageError;
    }
    Out("ran", true, ranDetail);
    await CloseForm(f);

    await WaitGo("end");
    // End ONLY when every test ran. (allExecuted is always true here; the check keeps the rule next to the call.)
    if (allExecuted)
    {
        var ef = await OpenPage(91015);
        await Set(ef, "Attempt Id", attemptId);
        await Set(ef, "Op Seq", opSeq);
        await Act(ef, "End");
        var endedVal = Find(ef, "Ended").StringValue;
        var endReason = ReasonOf(ef);
        if (!Yes(endedVal) || endReason != "") throw new DriverFailure("end-refused", $"Ended={endedVal}, Reason={endReason}", 3);
        ended = true;
        Out("ended", true, new { ended = endedVal, reason = endReason });
        await CloseForm(ef);
        await WaitGo("close");
    }
}
catch (DriverFailure e) { Fail(e.Name, e.Message, e.Code); }
catch (Exception e) { Fail("session-error", $"{e.GetType().Name}: {e.Message}", 6); }
finally
{
    // Closing without End when the run did not finish: the op stays in flight (the TypeScript side decides).
    try
    {
        session.CloseSessionAsync();
        var end = DateTime.UtcNow + stepDl;
        while (session.State != ClientSessionState.Closed && session.State != ClientSessionState.InError && DateTime.UtcNow < end) await Task.Delay(50);
        Out("closed", session.State == ClientSessionState.Closed, new { state = session.State.ToString(), ended });
    }
    catch (Exception e) { Out("closed", false, new { error = "close-failed", message = $"{e.GetType().Name}: {e.Message}", ended }); }
}
return exitCode;

// One method-line row as read from the repeater. LineType null = the column is absent.
record Line(string CodeunitId, string Name, string LineType, string Run);

static class Pure
{
    // Measured on bcwin (BC 28.4, 2026-11-28): "Line Type" reads the option ORDINAL, "1" = Function, "0" = Codeunit.
    // Ordinal only: a caption would break on a translated BC.
    public static bool IsFunctionLine(string lineType) => lineType == "1";

    // PR-511 amendment 2 item 2 (measured): the end marker of the GetCodeCoverage sequence is CCInfo = "Done.".
    public static bool IsDoneInfo(string info) => info == "Done.";

    static bool IsNo(string s) => s != null && (s.Equals("No", StringComparison.OrdinalIgnoreCase) || s.Equals("false", StringComparison.OrdinalIgnoreCase));

    static bool IsYes(string s) => s != null && (s.Equals("Yes", StringComparison.OrdinalIgnoreCase) || s.Equals("true", StringComparison.OrdinalIgnoreCase));

    // Amendment 2 item 1 / amendment 4 item 1: the read-back of what the driver set. CCTrackingType and CCMap are Int32
    // ordinals, read as "3" and "2" (collecting) or "0" and "0" (not collecting, or a restore of the user's own values).
    public static (string Name, string Message)? CheckCoverageSettings(string trackAll, string trackingType, string map, (string TrackAll, string TrackingType, string Map) want)
    {
        var wantYes = IsYes(want.TrackAll);
        if (wantYes ? !IsYes(trackAll) : !IsNo(trackAll)) return ("coverage-setting-mismatch", $"CCTrackAllSessions reads {trackAll ?? "<null>"}, wanted {want.TrackAll}");
        if (trackingType != want.TrackingType) return ("coverage-setting-mismatch", $"CCTrackingType reads {trackingType ?? "<null>"}, wanted {want.TrackingType}");
        if (map != want.Map) return ("coverage-setting-mismatch", $"CCMap reads {map ?? "<null>"}, wanted {want.Map}");
        return null;
    }

    // Addendum item 7: the Function lines of DEFAULT's first viewport that show Run = false. A line with no Run cell is not named here (the caller refuses it).
    public static List<string> DisabledFunctionLines(IEnumerable<Line> lines) =>
        lines.Where(l => (l.LineType == null || IsFunctionLine(l.LineType)) && l.Run != null && !IsYes(l.Run)).Select(l => l.Name ?? "<unnamed>").ToList();

    // Addendum item 7, failing closed: `lines` null means no repeater was found, so the starting suite could not be read.
    public static (string Name, string Message)? CheckStartingSuite(List<Line> lines, string suite)
    {
        if (lines == null) return ("control-missing", "no repeater (method lines) on page 130455, so the starting suite's Run flags cannot be checked");
        if (lines.Any(l => (l.LineType == null || IsFunctionLine(l.LineType)) && l.Run == null))
            return ("control-missing", "a method line of the starting suite has no Run cell");
        var disabled = DisabledFunctionLines(lines);
        if (disabled.Count > 0)
            return ("client-default-suite-has-disabled-tests", $"suite '{suite}' has test(s) switched off (Run = false): {string.Join(", ", disabled)}. LethAL's ops rebuild the suite's method lines and would switch them on again, so the run is refused. Only the first viewport of lines is checked.");
        return null;
    }

    // Amendment 2 item 2 / amendment 3 item 7: after ClearCodeCoverage, ONE download must be an empty text with CCInfo "Done.".
    public static (string Name, string Message)? CheckStaleControl(string text, string info)
    {
        if (!string.IsNullOrEmpty(text)) return ("coverage-stale-rows", $"rows remain after ClearCodeCoverage ({text.Length} chars)");
        if (!IsDoneInfo(info)) return ("coverage-clear-unconfirmed", $"CCInfo reads {info ?? "<null>"} after ClearCodeCoverage, wanted Done.");
        return null;
    }

    // Amendment 6. `lines` are the Function lines of the first viewport. They must be a prefix of `declared` with Run set;
    // when `complete` (the viewport holds the whole codeunit) they must equal `declared`. Null = ok.
    public static (string Name, string Message)? CheckFirstViewport(IReadOnlyList<(string Name, bool Run)> lines, IReadOnlyList<string> declared, bool complete)
    {
        if (lines.Count > declared.Count || !lines.Select(l => l.Name).SequenceEqual(declared.Take(lines.Count)))
            return ("methods-mismatch", $"page lines [{string.Join(", ", lines.Select(l => l.Name))}] are not a prefix of declared [{string.Join(", ", declared)}]");
        if (complete && lines.Count != declared.Count)
            return ("methods-mismatch", $"page lines [{string.Join(", ", lines.Select(l => l.Name))}] differ from declared [{string.Join(", ", declared)}]");
        var off = lines.Where(l => !l.Run).Select(l => l.Name).ToList();
        return off.Count > 0 ? ("run-flag-false", $"Run is not set on: {string.Join(", ", off)}") : null;
    }
}

static class SelfTest
{
    static int fails;
    static void Check(string name, bool ok)
    {
        Console.Out.WriteLine($"{(ok ? "PASS" : "FAIL")} {name}");
        if (!ok) fails++;
    }
    static (string Name, bool Run) R(string n, bool run = true) => (n, run);
    static readonly string[] Decl = { "A", "B", "C" };

    public static int Run()
    {
        Check("IsFunctionLine \"1\" is true", Pure.IsFunctionLine("1"));
        Check("IsFunctionLine \"0\" is false", !Pure.IsFunctionLine("0"));
        Check("IsFunctionLine \"2\" is false", !Pure.IsFunctionLine("2"));
        Check("IsFunctionLine \"Function\" is false", !Pure.IsFunctionLine("Function"));
        Check("IsFunctionLine \"\" is false", !Pure.IsFunctionLine(""));
        Check("IsFunctionLine null is false", !Pure.IsFunctionLine(null));

        Check("incomplete prefix passes", Pure.CheckFirstViewport(new[] { R("A"), R("B") }, Decl, false) == null);
        Check("complete equal list passes", Pure.CheckFirstViewport(new[] { R("A"), R("B"), R("C") }, Decl, true) == null);
        Check("out-of-order line fails", Pure.CheckFirstViewport(new[] { R("B"), R("A") }, Decl, false) is { Name: "methods-mismatch" });
        Check("undeclared line fails", Pure.CheckFirstViewport(new[] { R("A"), R("X") }, Decl, false) is { Name: "methods-mismatch" });
        Check("Run=false line fails", Pure.CheckFirstViewport(new[] { R("A"), R("B", false) }, Decl, false) is { Name: "run-flag-false" });
        Check("complete list missing a method fails", Pure.CheckFirstViewport(new[] { R("A"), R("B") }, Decl, true) is { Name: "methods-mismatch" });
        Check("more lines than declared fails", Pure.CheckFirstViewport(new[] { R("A"), R("B"), R("C"), R("D") }, Decl, false) is { Name: "methods-mismatch" });

        Check("IsDoneInfo Done. is true", Pure.IsDoneInfo("Done."));
        Check("IsDoneInfo a test name is false", !Pure.IsDoneInfo("79100,M1"));
        Check("IsDoneInfo empty and null are false", !Pure.IsDoneInfo("") && !Pure.IsDoneInfo(null));

        var on = ("No", "3", "2");
        var off = ("No", "0", "0");
        Check("settings No/3/2 pass", Pure.CheckCoverageSettings("No", "3", "2", on) == null);
        Check("settings false/3/2 pass", Pure.CheckCoverageSettings("false", "3", "2", on) == null);
        Check("track-all Yes fails", Pure.CheckCoverageSettings("Yes", "3", "2", on) is { Name: "coverage-setting-mismatch" });
        Check("track-all null fails", Pure.CheckCoverageSettings(null, "3", "2", on) is { Name: "coverage-setting-mismatch" });
        Check("tracking type 2 fails", Pure.CheckCoverageSettings("No", "2", "2", on) is { Name: "coverage-setting-mismatch" });
        Check("map 1 fails", Pure.CheckCoverageSettings("No", "3", "1", on) is { Name: "coverage-setting-mismatch" });
        Check("off settings No/0/0 pass", Pure.CheckCoverageSettings("No", "0", "0", off) == null);
        Check("off wanted, tracking left on fails", Pure.CheckCoverageSettings("No", "3", "0", off) is { Name: "coverage-setting-mismatch" });
        Check("restore of a user's Yes/2/1 passes", Pure.CheckCoverageSettings("Yes", "2", "1", ("Yes", "2", "1")) == null);
        Check("restore of Yes read back No fails", Pure.CheckCoverageSettings("No", "2", "1", ("Yes", "2", "1")) is { Name: "coverage-setting-mismatch" });

        Check("starting suite: all Run passes", Pure.DisabledFunctionLines(new[] { new Line("", "A", "1", "Yes"), new Line("", "B", "1", "true") }).Count == 0);
        Check("starting suite: one Run=No is named", Pure.DisabledFunctionLines(new[] { new Line("", "A", "1", "Yes"), new Line("", "B", "1", "No") }).SequenceEqual(new[] { "B" }));
        Check("starting suite: the codeunit line is not a method", Pure.DisabledFunctionLines(new[] { new Line("", "CU", "0", "No") }).Count == 0);

        Check("starting suite: no repeater is control-missing", Pure.CheckStartingSuite(null, "DEFAULT") is { Name: "control-missing" });
        Check("starting suite: a line with no Run cell is control-missing", Pure.CheckStartingSuite(new List<Line> { new Line("", "A", "1", null) }, "DEFAULT") is { Name: "control-missing" });
        Check("starting suite: a disabled line is refused by name", Pure.CheckStartingSuite(new List<Line> { new Line("", "A", "1", "No") }, "DEFAULT") is { Name: "client-default-suite-has-disabled-tests" });
        Check("starting suite: all Run passes", Pure.CheckStartingSuite(new List<Line> { new Line("", "A", "1", "Yes") }, "DEFAULT") == null);

        Check("stale control: empty text and Done. passes", Pure.CheckStaleControl("", "Done.") == null);
        Check("stale control: null text and Done. passes", Pure.CheckStaleControl(null, "Done.") == null);
        Check("stale control: rows left fails", Pure.CheckStaleControl("Codeunit,1,1,0,1", "Done.") is { Name: "coverage-stale-rows" });
        Check("stale control: no Done. fails", Pure.CheckStaleControl("", "79100,M1") is { Name: "coverage-clear-unconfirmed" });

        Console.Out.WriteLine(fails == 0 ? "self-test ok" : $"self-test FAILED ({fails})");
        return fails == 0 ? 0 : 1;
    }
}

class DriverFailure : Exception
{
    public string Name { get; }
    public int Code { get; }
    public DriverFailure(string name, string message, int code) : base(message) { Name = name; Code = code; }
}
