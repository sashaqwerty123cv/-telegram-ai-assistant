using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Forms;
using System.Drawing;
using System.Drawing.Imaging;

Console.Title = "Telegram PC Agent";

const string defaultBaseUrl = "https://telegram-ai-assistant-8ucg.onrender.com";
var baseUrl = (Environment.GetEnvironmentVariable("PC_AGENT_URL") ?? defaultBaseUrl).TrimEnd('/');
var tokenPath = Path.Combine(
    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
    "TelegramPcAgent", "device-token.txt");

using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };

string? token = null;
if (File.Exists(tokenPath))
{
    token = (await File.ReadAllTextAsync(tokenPath)).Trim();
    if (string.IsNullOrWhiteSpace(token)) token = null;
}

if (token is null)
{
    Console.Write("Отправь боту /pair и введи код: ");
    var code = Console.ReadLine()?.Trim();
    if (string.IsNullOrWhiteSpace(code))
    {
        Console.WriteLine("Код не введён.");
        return;
    }

    try
    {
        using var response = await http.PostAsJsonAsync($"{baseUrl}/pc/pair", new
        {
            code,
            hostname = Environment.MachineName
        });
        var result = await response.Content.ReadFromJsonAsync<PairResponse>();
        if (!response.IsSuccessStatusCode || result?.ok != true || string.IsNullOrWhiteSpace(result.token))
        {
            Console.WriteLine("Не удалось привязать ПК. Отправь /pair и попробуй снова.");
            return;
        }

        token = result.token;
        Directory.CreateDirectory(Path.GetDirectoryName(tokenPath)!);
        await File.WriteAllTextAsync(tokenPath, token);
        Console.WriteLine("ПК успешно привязан.");
    }
    catch (Exception ex)
    {
        Console.WriteLine($"Ошибка привязки: {ex.Message}");
        return;
    }
}

if (args.Contains("--pair-only", StringComparer.OrdinalIgnoreCase))
    return;

http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
Console.WriteLine("Telegram PC Agent запущен.");

using var stop = new CancellationTokenSource();
Console.CancelKeyPress += (_, e) => { e.Cancel = true; stop.Cancel(); };
var lastHeartbeat = DateTime.MinValue;

while (!stop.IsCancellationRequested)
{
    try
    {
        if (DateTime.UtcNow - lastHeartbeat >= TimeSpan.FromSeconds(15))
        {
            var heartbeat = new
            {
                hostname = Environment.MachineName,
                os = $"Windows {Environment.OSVersion.Version}",
                uptimeSeconds = Environment.TickCount64 / 1000
            };
            using var response = await http.PostAsJsonAsync(
                $"{baseUrl}/pc/heartbeat", heartbeat, stop.Token);
            if (response.StatusCode == System.Net.HttpStatusCode.Unauthorized)
            {
                Console.WriteLine("Привязка отклонена. Удали device-token.txt и привяжи ПК заново.");
                break;
            }
            response.EnsureSuccessStatusCode();
            lastHeartbeat = DateTime.UtcNow;
        }

        using var pollResponse = await http.PostAsJsonAsync(
            $"{baseUrl}/pc/commands", new { }, stop.Token);
        pollResponse.EnsureSuccessStatusCode();
        var poll = await pollResponse.Content.ReadFromJsonAsync<CommandsResponse>(cancellationToken: stop.Token);
        if (poll?.commands is not null)
        {
            foreach (var command in poll.commands)
            {
                if (stop.IsCancellationRequested) break;
                await ExecuteCommandAsync(command, http, baseUrl, stop.Token);
            }
        }
    }
    catch (OperationCanceledException) when (stop.IsCancellationRequested) { break; }
    catch (HttpRequestException ex) { Console.WriteLine($"Связь с сервером: {ex.Message}"); }
    catch (Exception ex) { Console.WriteLine($"Ошибка агента: {ex.Message}"); }

    try { await Task.Delay(TimeSpan.FromSeconds(3), stop.Token); }
    catch (OperationCanceledException) { break; }
}

static async Task ExecuteCommandAsync(PcCommand command, HttpClient http, string baseUrl, CancellationToken ct)
{
    try
    {
        switch (command.type)
        {
            case "screenshot":
                using (var bitmap = CaptureScreen())
        {
            using var stream = new MemoryStream();
            bitmap.Save(stream, ImageFormat.Png);
            using var content = new ByteArrayContent(stream.ToArray());
            content.Headers.ContentType = new MediaTypeHeaderValue("image/png");
            using var response = await http.PostAsync(
                $"{baseUrl}/pc/screenshot?commandId={Uri.EscapeDataString(command.id)}", content, ct);
            response.EnsureSuccessStatusCode();
        }
                break;
            case "lock":
                if (!NativeMethods.LockWorkStation())
                    throw new InvalidOperationException("Windows не смогла заблокировать рабочую станцию.");
                break;
            default:
                throw new InvalidOperationException("Неизвестная команда.");
        }

        if (command.type != "screenshot")
            await SendResultAsync(http, baseUrl, command, true, null, ct);
    }
    catch (Exception ex) when (ex is not OperationCanceledException)
    {
        await SendResultAsync(http, baseUrl, command, false, ex.Message, ct);
    }
}

static Bitmap CaptureScreen()
{
    var bounds = Screen.PrimaryScreen?.Bounds
        ?? throw new InvalidOperationException("Не найден основной экран.");
    var bitmap = new Bitmap(bounds.Width, bounds.Height);
    using var graphics = Graphics.FromImage(bitmap);
    graphics.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size);
    return bitmap;
}

static async Task SendResultAsync(HttpClient http, string baseUrl, PcCommand command,
    bool ok, string? message, CancellationToken ct)
{
    using var response = await http.PostAsJsonAsync($"{baseUrl}/pc/result", new
    {
        commandId = command.id,
        type = command.type,
        ok,
        message
    }, ct);
    response.EnsureSuccessStatusCode();
}

static class NativeMethods
{
    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool LockWorkStation();
}

sealed class PairResponse
{
    public bool ok { get; set; }
    public string? token { get; set; }
}
sealed class CommandsResponse
{
    public bool ok { get; set; }
    public PcCommand[]? commands { get; set; }
}
sealed class PcCommand
{
    public string id { get; set; } = "";
    public string type { get; set; } = "";
}
