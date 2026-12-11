using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Forms;
using System.Drawing;
using System.Drawing.Imaging;

Console.Title = "Telegram PC Agent";
const string agentVersion = "5.1.0";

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
                agentVersion,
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
            case "launch_edge":
                LaunchEdge();
                break;
            case "search_web":
                SearchWithEdge(command.query);
                break;
            case "launch_discord":
                LaunchAllowedApp("discord");
                break;
            case "launch_steam":
                LaunchAllowedApp("steam");
                break;
            case "launch_notepad":
                LaunchAllowedApp("notepad");
                break;
            case "launch_calculator":
                LaunchAllowedApp("calculator");
                break;
            case "volume_up":
                NativeMethods.keybd_event(0xAF, 0, 0, UIntPtr.Zero);
                break;
            case "volume_down":
                NativeMethods.keybd_event(0xAE, 0, 0, UIntPtr.Zero);
                break;
            case "volume_mute":
                NativeMethods.keybd_event(0xAD, 0, 0, UIntPtr.Zero);
                break;
            case "shutdown":
                RunShutdown("/s");
                break;
            case "restart":
                RunShutdown("/r");
                break;
            case "cancel_power":
                RunShutdown("/a");
                break;
            case "update":
                await PrepareAndLaunchUpdateAsync(ct);
                await SendResultAsync(http, baseUrl, command, true, "Обновление запущено", ct);
                Environment.Exit(0);
                break;
            default:
                throw new InvalidOperationException($"Неизвестная команда агента: '{command.type}'. Версия агента: {agentVersion}.");
        }

        if (command.type != "screenshot")
            await SendResultAsync(http, baseUrl, command, true, null, ct);
    }
    catch (Exception ex) when (ex is not OperationCanceledException)
    {
        await SendResultAsync(http, baseUrl, command, false, ex.Message, ct);
    }
}

static void LaunchEdge(string? url = null)
{
    string? executable = FindExecutable(
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft", "Edge", "Application", "msedge.exe"),
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe"),
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "Edge", "Application", "msedge.exe"));
    if (executable is null)
        throw new InvalidOperationException("Microsoft Edge не найден на этом компьютере.");
    var start = new System.Diagnostics.ProcessStartInfo
    {
        FileName = executable,
        UseShellExecute = true
    };
    if (!string.IsNullOrWhiteSpace(url))
        start.ArgumentList.Add(url);
    System.Diagnostics.Process.Start(start);
}

static void SearchWithEdge(string? query)
{
    if (string.IsNullOrWhiteSpace(query))
        throw new InvalidOperationException("Напиши запрос после команды /search.");
    var url = "https://www.bing.com/search?q=" + Uri.EscapeDataString(query.Trim());
    LaunchEdge(url);
}

static void LaunchAllowedApp(string app)
{
    string? executable = app switch
    {
        "discord" => FindExecutable(
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Discord", "Update.exe")),
        "steam" => FindExecutable(
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Steam", "steam.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Steam", "steam.exe")),
        "notepad" => "notepad.exe",
        "calculator" => "calc.exe",
        _ => null
    };
    if (executable is null)
        throw new InvalidOperationException("Программа не найдена или не входит в список разрешённых.");
    var start = new System.Diagnostics.ProcessStartInfo
    {
        FileName = executable,
        UseShellExecute = true
    };
    if (app == "discord" && executable.EndsWith("Update.exe", StringComparison.OrdinalIgnoreCase))
        start.Arguments = "--processStart Discord.exe";
    System.Diagnostics.Process.Start(start);
}

static string? FindExecutable(params string[] paths) =>
    paths.FirstOrDefault(path => !string.IsNullOrWhiteSpace(path) && File.Exists(path));

static void RunShutdown(string mode)
{
    var start = new System.Diagnostics.ProcessStartInfo
    {
        FileName = "shutdown.exe",
        UseShellExecute = false,
        CreateNoWindow = true
    };
    start.ArgumentList.Add(mode);
    if (mode is "/s" or "/r")
    {
        start.ArgumentList.Add("/t");
        start.ArgumentList.Add("30");
        start.ArgumentList.Add("/c");
        start.ArgumentList.Add("Запрос из Telegram PC Agent");
    }
    System.Diagnostics.Process.Start(start);
}

static async Task PrepareAndLaunchUpdateAsync(CancellationToken ct)
{
    const string releaseApi = "https://api.github.com/repos/sashaqwerty123cv/-telegram-ai-assistant/releases/latest";
    using var request = new HttpRequestMessage(HttpMethod.Get, releaseApi);
    request.Headers.UserAgent.ParseAdd("TelegramPcAgent");
    using var githubClient = new HttpClient { Timeout = TimeSpan.FromMinutes(5) };
    using var response = await githubClient.SendAsync(request, ct);
    if (!response.IsSuccessStatusCode)
    {
        var details = (await response.Content.ReadAsStringAsync(ct)).Trim();
        if (details.Length > 240) details = details[..240];
        throw new InvalidOperationException($"GitHub API вернул HTTP {(int)response.StatusCode}: {details}");
    }
    var release = await response.Content.ReadFromJsonAsync<GitHubRelease>(cancellationToken: ct)
        ?? throw new InvalidOperationException("GitHub не вернул данные релиза.");

    var zipAsset = release.assets?.FirstOrDefault(a => a.name == "PcAgent-win-x64.zip")
        ?? throw new InvalidOperationException("В релизе нет PcAgent-win-x64.zip.");
    var hashAsset = release.assets?.FirstOrDefault(a => a.name == "PcAgent-win-x64.zip.sha256")
        ?? throw new InvalidOperationException("В релизе нет файла контрольной суммы.");

    using var downloadClient = new HttpClient { Timeout = TimeSpan.FromMinutes(5) };
    downloadClient.DefaultRequestHeaders.UserAgent.ParseAdd("TelegramPcAgent");
    var zipBytes = await DownloadGitHubAssetAsync(downloadClient, zipAsset, ct);
    var hashBytes = await DownloadGitHubAssetAsync(downloadClient, hashAsset, ct);
    var hashText = System.Text.Encoding.UTF8.GetString(hashBytes);
    var expectedHash = hashText.Trim().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)[0];
    var actualHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(zipBytes));
    if (!string.Equals(expectedHash, actualHash, StringComparison.OrdinalIgnoreCase))
        throw new InvalidOperationException("Проверка SHA-256 не прошла. Обновление отменено.");

    if (zipBytes.Length < 1024 * 1024)
        throw new InvalidOperationException("GitHub вернул слишком маленький архив обновления.");

    var appDir = AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
    var archivePath = Path.Combine(appDir, "PcAgent-update.zip");
    var scriptPath = Path.Combine(appDir, "apply-update.ps1");
    var exePath = Path.Combine(appDir, "PcAgent.exe");
    await File.WriteAllBytesAsync(archivePath, zipBytes, ct);

    const string updaterScript = """
param([int]$WaitPid, [string]$Archive, [string]$Target, [string]$TaskName)
$ErrorActionPreference = 'Stop'
$backup = "$Target.backup"
$temp = "$Archive.extract"
try {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    while (Get-Process -Id $WaitPid -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 500 }
    Remove-Item -Recurse -Force $temp -ErrorAction SilentlyContinue
    Expand-Archive -LiteralPath $Archive -DestinationPath $temp -Force
    $source = Join-Path $temp 'PcAgent.exe'
    if (-not (Test-Path $source)) { throw 'PcAgent.exe missing in release archive' }
    Copy-Item -LiteralPath $Target -Destination $backup -Force
    Copy-Item -LiteralPath $source -Destination $Target -Force
    Start-ScheduledTask -TaskName $TaskName
    Remove-Item -Force $backup -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force $temp -ErrorAction SilentlyContinue
    Remove-Item -Force $Archive -ErrorAction SilentlyContinue
} catch {
    if (Test-Path $backup) { Copy-Item -LiteralPath $backup -Destination $Target -Force }
    Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    throw
}
""";
    await File.WriteAllTextAsync(scriptPath, updaterScript, ct);

    var start = new System.Diagnostics.ProcessStartInfo
    {
        FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        UseShellExecute = false,
        CreateNoWindow = true
    };
    start.ArgumentList.Add("-NoProfile");
    start.ArgumentList.Add("-ExecutionPolicy");
    start.ArgumentList.Add("Bypass");
    start.ArgumentList.Add("-File");
    start.ArgumentList.Add(scriptPath);
    start.ArgumentList.Add("-WaitPid");
    start.ArgumentList.Add(Environment.ProcessId.ToString());
    start.ArgumentList.Add("-Archive");
    start.ArgumentList.Add(archivePath);
    start.ArgumentList.Add("-Target");
    start.ArgumentList.Add(exePath);
    start.ArgumentList.Add("-TaskName");
    start.ArgumentList.Add("Telegram PC Agent");
    var updaterProcess = System.Diagnostics.Process.Start(start);
    if (updaterProcess is null)
        throw new InvalidOperationException("Не удалось запустить помощник обновления.");
}

static async Task<byte[]> DownloadGitHubAssetAsync(HttpClient client, GitHubReleaseAsset asset, CancellationToken ct)
{
    if (string.IsNullOrWhiteSpace(asset.url))
        throw new InvalidOperationException($"GitHub не указал API-ссылку для файла {asset.name}.");

    using var request = new HttpRequestMessage(HttpMethod.Get, asset.url);
    request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/octet-stream"));
    using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
    if (!response.IsSuccessStatusCode)
    {
        var details = (await response.Content.ReadAsStringAsync(ct)).Trim();
        if (details.Length > 240) details = details[..240];
        throw new InvalidOperationException($"Не удалось скачать {asset.name}: HTTP {(int)response.StatusCode}. {details}");
    }

    return await response.Content.ReadAsByteArrayAsync(ct);
}

static async Task<SystemMetrics> CollectMetricsAsync()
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

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern void keybd_event(byte virtualKey, byte scanCode, uint flags, UIntPtr extraInfo);
}

sealed class GitHubRelease
{
    public GitHubReleaseAsset[]? assets { get; set; }
}
sealed class GitHubReleaseAsset
{
    public long id { get; set; }
    public string name { get; set; } = "";
    public string url { get; set; } = "";
    public string browser_download_url { get; set; } = "";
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
    public string? query { get; set; }
}

sealed record SystemMetrics(double? CpuPercent, double? MemoryUsedGb, double? MemoryTotalGb,
    double? DiskFreeGb, double? DiskTotalGb);
