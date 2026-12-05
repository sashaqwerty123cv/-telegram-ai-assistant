
using System;

Console.Title = "Telegram PC Agent";

Console.WriteLine("================================");
Console.WriteLine("       TELEGRAM PC AGENT");
Console.WriteLine("================================");
Console.WriteLine();

Console.WriteLine("Агент запущен!");
Console.WriteLine($"Компьютер: {Environment.MachineName}");
Console.WriteLine($"Windows: {Environment.OSVersion.Version}");
Console.WriteLine($"Архитектура: {(Environment.Is64BitOperatingSystem ? "64-bit" : "32-bit")}");

var uptime = TimeSpan.FromMilliseconds(Environment.TickCount64);

Console.WriteLine($"ПК работает: {uptime.Days} дн. {uptime.Hours} ч. {uptime.Minutes} мин.");

Console.WriteLine();
Console.WriteLine("Статус: ПК В СЕТИ");
Console.WriteLine();
Console.WriteLine("Нажми любую клавишу для выхода.");

Console.ReadKey();
