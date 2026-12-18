using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;

if (args.Length is < 1 or > 2 ||
    (args.Length == 2 && args[1] != "--crash-harbor-0007"))
{
    Console.Error.WriteLine("Usage: RetryOutbox <database> [--crash-harbor-0007]");
    return 2;
}

var crashFixture = args.Length == 2;
var ledger = new Ledger(Path.GetFullPath(args[0]));
ledger.Initialize();
var builder = WebApplication.CreateSlimBuilder();
builder.Logging.ClearProviders();
builder.WebHost.ConfigureKestrel(options =>
{
    options.Listen(IPAddress.Loopback, 0);
    options.Limits.MaxRequestBodySize = 4096;
});
var app = builder.Build();

app.MapPost("/tenants/{tenant}/events/{id}", async (string tenant, string id, HttpRequest request) =>
{
    if (!Valid(tenant, id))
        return Results.NotFound();
    using var document = await ReadBody(request, "sku", "delta");
    if (document is null)
        return Results.BadRequest();
    var root = document.RootElement;
    var sku = ReadString(root, "sku");
    if (sku is null || !Regex.IsMatch(sku, "\\A[0-9]{5}\\z", RegexOptions.CultureInvariant) ||
        root.GetProperty("delta").ValueKind != JsonValueKind.Number ||
        !root.GetProperty("delta").TryGetInt32(out var delta) || delta is 0 or < -1000 or > 1000)
        return Results.BadRequest();

    var result = ledger.Accept(tenant, id, sku, delta);
    if (crashFixture && tenant == "harbor" && id == "evt-0007" && result.Status == 201)
        Environment.Exit(73); // Commit already returned. No HTTP response was written.
    return result.Status == 409
        ? Results.Conflict(new { error = "payload conflict" })
        : Results.Json(new { receipt = result.Receipt }, statusCode: result.Status);
});

app.MapPost("/tenants/{tenant}/outbox/claim", (string tenant) =>
{
    if (!Known(tenant))
        return Results.NotFound();
    var lease = ledger.Claim(tenant);
    return lease is null ? Results.NoContent() : Results.Json(lease);
});

app.MapPost("/tenants/{tenant}/outbox/{id}/settle", async (string tenant, string id, HttpRequest request) =>
{
    if (!Valid(tenant, id))
        return Results.NotFound();
    using var document = await ReadBody(request, "state", "token");
    if (document is null)
        return Results.BadRequest();
    var state = ReadString(document.RootElement, "state");
    var token = ReadString(document.RootElement, "token");
    if (state is not ("sent" or "blocked") || !Guid.TryParseExact(token, "N", out _))
        return Results.BadRequest();

    return ledger.Settle(tenant, id, token!, state) ? Results.Ok() : Results.Conflict();
});

app.MapPost("/tenants/{tenant}/outbox/redrive", (string tenant) =>
    Known(tenant) ? Results.Json(new { queued = ledger.Redrive(tenant) }) : Results.NotFound());

await app.StartAsync();
Console.WriteLine($"READY {app.Urls.Single()}");
await app.WaitForShutdownAsync();
return 0;

static bool Known(string tenant) => tenant is "harbor" or "ridge";

static bool Valid(string tenant, string id) =>
    Known(tenant) && Regex.IsMatch(id, "\\Aevt-[0-9]{4}\\z", RegexOptions.CultureInvariant);

static async Task<JsonDocument?> ReadBody(HttpRequest request, string first, string second)
{
    JsonDocument document;
    try
    {
        document = await JsonDocument.ParseAsync(request.Body,
            new JsonDocumentOptions { MaxDepth = 4 }, request.HttpContext.RequestAborted);
    }
    catch (JsonException)
    {
        return null;
    }
    if (document.RootElement.ValueKind == JsonValueKind.Object)
    {
        var keys = document.RootElement.EnumerateObject().Select(property => property.Name).ToArray();
        if (keys.Length == 2 && keys.Contains(first) && keys.Contains(second))
            return document;
    }
    document.Dispose();
    return null;
}

static string? ReadString(JsonElement root, string name) =>
    root.GetProperty(name).ValueKind == JsonValueKind.String ? root.GetProperty(name).GetString() : null;
