using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Forms;
using System.Drawing;
using System.Drawing.Imaging;
using System.Diagnostics;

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
            var metrics = await CollectMetricsAsync();
            var heartbeat = new
            {
                hostname = Environment.MachineName,
                os = $"Windows {Environment.OSVersion.Version}",
                uptimeSeconds = Environment.TickCount64 / 1000,
                cpuPercent = metrics.CpuPercent,
                memoryUsedGb = metrics.MemoryUsedGb,
                memoryTotalGb = metrics.MemoryTotalGb,
                diskFreeGb = metrics.DiskFreeGb,
                diskTotalGb = metrics.DiskTotalGb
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
            case "launch:chrome":
            case "launch:discord":
            case "launch:steam":
            case "launch:notepad":
            case "launch:calculator":
                LaunchAllowedApp(command.type["launch:".Length..]);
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

static void LaunchAllowedApp(string appId)
{
    var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
    var programFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);

    ProcessStartInfo StartInfo(string file, string? arguments = null) => new()
    {
        FileName = file,
        Arguments = arguments ?? "",
        UseShellExecute = true
    };

    Process? process = appId switch
    {
        "notepad" => Process.Start(StartInfo("notepad.exe")),
        "calculator" => Process.Start(StartInfo("calc.exe")),
        "chrome" => StartFirstExisting(new[]
        {
            Path.Combine(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
            Path.Combine(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
            Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe")
        }, "chrome.exe"),
        "steam" => StartFirstExisting(new[]
        {
            Path.Combine(programFilesX86, "Steam", "steam.exe"),
            Path.Combine(programFiles, "Steam", "steam.exe")
        }),
        "discord" => StartFirstExisting(new[]
        {
            Path.Combine(local, "Discord", "Update.exe")
        }, null, "--processStart Discord.exe"),
        _ => throw new InvalidOperationException("Приложение не входит в список разрешённых.")
    };

    if (process is null)
        throw new InvalidOperationException("Программа не найдена. Возможно, она не установлена.");
}

static Process? StartFirstExisting(IEnumerable<string> paths, string? fallback = null, string? arguments = null)
{
    foreach (var path in paths)
        if (File.Exists(path))
            return Process.Start(new ProcessStartInfo
            {
                FileName = path,
                Arguments = arguments ?? "",
                UseShellExecute = true
            });

    if (fallback is not null)
        return Process.Start(new ProcessStartInfo
        {
            FileName = fallback,
            Arguments = arguments ?? "",
            UseShellExecute = true
        });

    return null;
}

static async Task<SystemMetrics> CollectMetricsAsync()
{
{
    var cpuBefore = NativeMethods.ReadCpuTimes();
    await Task.Delay(350);
    var cpuAfter = NativeMethods.ReadCpuTimes();
    double? cpuPercent = null;
    if (cpuBefore is not null && cpuAfter is not null)
    {
        var total = (cpuAfter.Value.Kernel + cpuAfter.Value.User) -
                    (cpuBefore.Value.Kernel + cpuBefore.Value.User);
        var idle = cpuAfter.Value.Idle - cpuBefore.Value.Idle;
        if (total > 0 && total >= idle)
            cpuPercent = Math.Clamp((double)(total - idle) * 100d / total, 0d, 100d);
    }

    var memory = new NativeMethods.MemoryStatusEx { Length = (uint)Marshal.SizeOf<NativeMethods.MemoryStatusEx>() };
    double? memoryTotalGb = null;
    double? memoryUsedGb = null;
    if (NativeMethods.GlobalMemoryStatusEx(ref memory))
    {
        memoryTotalGb = memory.TotalPhys / 1073741824d;
        memoryUsedGb = (memory.TotalPhys - memory.AvailPhys) / 1073741824d;
    }

    double? diskFreeGb = null;
    double? diskTotalGb = null;
    try
    {
        var drive = new DriveInfo("C:\\");
        if (drive.IsReady)
        {
            diskFreeGb = drive.AvailableFreeSpace / 1073741824d;
            diskTotalGb = drive.TotalSize / 1073741824d;
        }
    }
    catch { }

    return new SystemMetrics(cpuPercent, memoryUsedGb, memoryTotalGb, diskFreeGb, diskTotalGb);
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
    [StructLayout(LayoutKind.Sequential)]
    internal struct FileTime
    {
        public uint Low;
        public uint High;
        public ulong ToUInt64() => ((ulong)High << 32) | Low;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    internal struct MemoryStatusEx
    {
        public uint Length;
        public uint MemoryLoad;
        public ulong TotalPhys;
        public ulong AvailPhys;
        public ulong TotalPageFile;
        public ulong AvailPageFile;
        public ulong TotalVirtual;
        public ulong AvailVirtual;
        public ulong AvailExtendedVirtual;
    }

    internal readonly record struct CpuTimes(ulong Idle, ulong Kernel, ulong User);

    internal static CpuTimes? ReadCpuTimes()
    {
        if (!GetSystemTimes(out var idle, out var kernel, out var user)) return null;
        return new CpuTimes(idle.ToUInt64(), kernel.ToUInt64(), user.ToUInt64());
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetSystemTimes(out FileTime idle, out FileTime kernel, out FileTime user);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool GlobalMemoryStatusEx(ref MemoryStatusEx buffer);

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

sealed record SystemMetrics(double? CpuPercent, double? MemoryUsedGb, double? MemoryTotalGb,
    double? DiskFreeGb, double? DiskTotalGb);
