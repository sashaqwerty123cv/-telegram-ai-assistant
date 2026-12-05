using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;

Console.Title = "Telegram PC Agent";

const string defaultBaseUrl = "https://telegram-ai-assistant-8ucg.onrender.com";
var baseUrl = (Environment.GetEnvironmentVariable("PC_AGENT_URL") ?? defaultBaseUrl).TrimEnd('/');
var tokenPath = Path.Combine(
    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
    "TelegramPcAgent", "device-token.txt");

using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };

Console.WriteLine("TELEGRAM PC AGENT");
Console.WriteLine($"Компьютер: {Environment.MachineName}");
Console.WriteLine($"Сервер: {baseUrl}");

string? token = null;
if (File.Exists(tokenPath))
{
    token = (await File.ReadAllTextAsync(tokenPath)).Trim();
    if (string.IsNullOrWhiteSpace(token)) token = null;
}

if (token is null)
{
    Console.WriteLine();
    Console.Write("Сначала отправь боту /pair, затем введи полученный код: ");
    var code = Console.ReadLine()?.Trim();
    if (string.IsNullOrWhiteSpace(code))
    {
        Console.WriteLine("Код не введён. Завершение.");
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
            Console.WriteLine("Не удалось привязать ПК. Проверь код и попробуй /pair ещё раз.");
            return;
        }

        token = result.token;
        Directory.CreateDirectory(Path.GetDirectoryName(tokenPath)!);
        await File.WriteAllTextAsync(tokenPath, token);
        Console.WriteLine("ПК успешно привязан! Секрет сохранён локально.");
    }
    catch (Exception ex)
    {
        Console.WriteLine($"Ошибка привязки: {ex.Message}");
        return;
    }
}

http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
Console.WriteLine("Агент запущен. Нажми Ctrl+C для выхода.");

using var stop = new CancellationTokenSource();
Console.CancelKeyPress += (_, e) => { e.Cancel = true; stop.Cancel(); };

while (!stop.IsCancellationRequested)
{
    try
    {
        var payload = new
        {
            hostname = Environment.MachineName,
            os = $"Windows {Environment.OSVersion.Version}",
            uptimeSeconds = Environment.TickCount64 / 1000
        };
        using var response = await http.PostAsJsonAsync(
            $"{baseUrl}/pc/heartbeat", payload, stop.Token);

        if (response.IsSuccessStatusCode)
            Console.WriteLine($"[{DateTime.Now:T}] ПК на связи с ботом.");
        else if (response.StatusCode == System.Net.HttpStatusCode.Unauthorized)
        {
            Console.WriteLine("Привязка больше не действует. Удали локальный токен и выполни /pair заново.");
            break;
        }
        else
            Console.WriteLine($"[{DateTime.Now:T}] Сервер ответил: {(int)response.StatusCode} {response.ReasonPhrase}");
    }
    catch (OperationCanceledException) when (stop.IsCancellationRequested) { break; }
    catch (Exception ex) { Console.WriteLine($"[{DateTime.Now:T}] Нет связи: {ex.Message}"); }

    try { await Task.Delay(TimeSpan.FromSeconds(15), stop.Token); }
    catch (OperationCanceledException) { break; }
}

Console.WriteLine("Агент остановлен.");

sealed class PairResponse
{
    public bool ok { get; set; }
    public string? token { get; set; }
}
