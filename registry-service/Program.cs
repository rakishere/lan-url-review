// LAN URL Review - elevated registry service.
//
// The only component allowed to write the registry, and it can only touch the incognito /
// InPrivate / guest-mode policy values in IncognitoPolicy.Allowlist. It listens on
// 127.0.0.1 only and requires the shared secret in X-Service-Secret, which only SYSTEM and
// Administrators can read. The LAN never reaches it directly: the agent calls it.
//
// GET /v1/users                              local user profiles (name, SID, hive loaded)
// GET /v1/incognito?user=NAME&scope=user|machine
// PUT /v1/incognito  {"user":"NAME","scope":"user|machine","disabled":true|false}
//
// Args: --data-dir <dir> (default C:\ProgramData\LanUrlReview)  --port <n> (default 47812)
using System.Net;
using System.Security.Cryptography;
using System.Text;
using LanUrlReview.RegistryService;

string dataDir = ArgValue(args, "--data-dir") ?? @"C:\ProgramData\LanUrlReview";
int port = int.TryParse(ArgValue(args, "--port"), out var p) ? p : 47812;
byte[] secret = SHA256.HashData(Encoding.UTF8.GetBytes(File.ReadAllText(Path.Combine(dataDir, "service-secret")).Trim()));

var builder = WebApplication.CreateBuilder(new WebApplicationOptions
{
    Args = args,
    ContentRootPath = AppContext.BaseDirectory,
});
builder.Host.UseWindowsService(o => o.ServiceName = "LanUrlReviewRegistry");
builder.WebHost.ConfigureKestrel(k =>
{
    k.AddServerHeader = false;
    k.Listen(IPAddress.Loopback, port);   // loopback only, never a LAN interface
    k.Limits.MaxRequestBodySize = 4096;
});

var app = builder.Build();

app.Use(async (ctx, next) =>
{
    var remote = ctx.Connection.RemoteIpAddress;
    if (remote is null || !IPAddress.IsLoopback(remote))
    {
        ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }
    // A browser page could reach loopback: refuse anything with an Origin header.
    if (ctx.Request.Headers.ContainsKey("Origin"))
    {
        ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }
    var presented = SHA256.HashData(Encoding.UTF8.GetBytes(ctx.Request.Headers["X-Service-Secret"].ToString()));
    if (!CryptographicOperations.FixedTimeEquals(presented, secret))
    {
        ctx.Response.StatusCode = StatusCodes.Status401Unauthorized;
        await ctx.Response.WriteAsJsonAsync(new { error = "unauthorized" });
        return;
    }
    try
    {
        await next();
    }
    catch (PolicyException ex)
    {
        ctx.Response.StatusCode = ex.Status;
        await ctx.Response.WriteAsJsonAsync(new { error = ex.Message });
    }
    catch (Exception ex) when (ex is UnauthorizedAccessException or System.Security.SecurityException)
    {
        ctx.Response.StatusCode = StatusCodes.Status500InternalServerError;
        await ctx.Response.WriteAsJsonAsync(new { error = "registry access denied: the registry service must run as SYSTEM/administrator" });
    }
});

app.MapGet("/v1/users", () => Results.Json(new { users = UserProfiles.List() }));

app.MapGet("/v1/incognito", (string? user, string? scope) =>
    Results.Json(IncognitoPolicy.Read(ParseScope(scope), user)));

app.MapPut("/v1/incognito", (SetRequest req, ILogger<Program> log) =>
{
    if (req.Disabled is null) throw new PolicyException(400, "\"disabled\" (true/false) is required");
    var scope = ParseScope(req.Scope);
    var state = IncognitoPolicy.Write(scope, req.User, req.Disabled.Value);
    log.LogInformation("Incognito {Action} (scope {Scope}, user {User})",
        req.Disabled.Value ? "disabled" : "enabled", scope, scope == PolicyScope.User ? req.User : "-");
    return Results.Json(state);
});

app.Run();

static PolicyScope ParseScope(string? s) => s switch
{
    null or "user" => PolicyScope.User,
    "machine" => PolicyScope.Machine,
    _ => throw new PolicyException(400, "scope must be user or machine"),
};

static string? ArgValue(string[] args, string name)
{
    int i = Array.IndexOf(args, name);
    return i >= 0 && i + 1 < args.Length ? args[i + 1] : null;
}

record SetRequest(string? User, string? Scope, bool? Disabled);

public partial class Program { }
