using System.Net.Http.Headers;
using System.Net.Http.Json;

Console.Title = "Telegram PC Agent";

var baseUrl = Environment.GetEnvironmentVariable("PC_AGENT_URL")?.TrimEnd('/');
var secret = Environment.GetEnvironmentVariable("PC_AGENT_SECRET");

if (string.IsNullOrWhiteSpace(baseUrl) || string.IsNullOrWhiteSpace(secret))
{
    Console.WriteLine("Не заданы PC_AGENT_URL и PC_AGENT_SECRET.");
    Console.WriteLine("Задай их в PowerShell перед запуском агента.");
    return;
}

using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };
http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", secret);

Console.WriteLine("TELEGRAM PC AGENT");
Console.WriteLine($"Компьютер: {Environment.MachineName}");
Console.WriteLine($"Windows: {Environment.OSVersion.Version}");
Console.WriteLine("Подключение к серверу... Нажми Ctrl+C для выхода.");

using var stop = new CancellationTokenSource();
Console.CancelKeyPress += (_, e) =>
{
    e.Cancel = true;
    stop.Cancel();
};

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
            Console.WriteLine($"[{DateTime.Now:T}] Связь с Render установлена.");
        else
            Console.WriteLine($"[{DateTime.Now:T}] Сервер ответил: {(int)response.StatusCode} {response.ReasonPhrase}");
    }
    catch (OperationCanceledException) when (stop.IsCancellationRequested)
    {
        break;
    }
    catch (Exception ex)
    {
        Console.WriteLine($"[{DateTime.Now:T}] Нет связи: {ex.Message}");
    }

    try
    {
        await Task.Delay(TimeSpan.FromSeconds(15), stop.Token);
    }
    catch (OperationCanceledException)
    {
        break;
    }
}

Console.WriteLine("Агент остановлен.");
