using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Forms;

[assembly: AssemblyTitle("GPT Security Observer Installer")]
[assembly: AssemblyProduct("GPT Security Observer")]
[assembly: AssemblyVersion("1.0.11.0")]
[assembly: AssemblyFileVersion("1.0.11.0")]

namespace GptSecurityObserverInstaller
{
    internal sealed class Payload
    {
        internal string FileName;
        internal string Resource;
        internal string Hash;
    }

    internal static class Package
    {
        internal const string Product = "GPT Security Observer";
        internal const string Version = "1.0.11";
        internal static readonly string[] FileNames = { "Administrador.exe", "Observador.exe", "Guia.txt" };

        internal static string InstallDirectory
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", Product); }
        }

        internal static string DataDirectory
        {
            get
            {
                string custom = Environment.GetEnvironmentVariable("GSO_DATA_DIR");
                return String.IsNullOrEmpty(custom)
                    ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Product)
                    : Path.GetFullPath(Path.Combine(InstallDirectory, custom));
            }
        }

        internal static string AdministratorArguments(string dataDirectory)
        {
            // Check presence only: the installer must never read or decrypt credentials.
            return File.Exists(Path.Combine(dataDirectory, "render.dpapi")) ? String.Empty : "--connect";
        }

        internal static List<Payload> ReadManifest()
        {
            var result = new List<Payload>();
            using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("package.hashes"))
            {
                if (stream == null) throw new InvalidDataException("El paquete no contiene su manifiesto.");
                using (var reader = new StreamReader(stream, Encoding.UTF8))
                {
                    string line;
                    while ((line = reader.ReadLine()) != null)
                    {
                        if (String.IsNullOrWhiteSpace(line)) continue;
                        string[] fields = line.Split('|');
                        if (fields.Length != 3 || !System.Text.RegularExpressions.Regex.IsMatch(fields[0], "^[a-f0-9]{64}$"))
                            throw new InvalidDataException("Manifiesto del paquete inválido.");
                        int index = Array.IndexOf(FileNames, fields[2]);
                        if (index < 0 || fields[1] != "package.file" + index.ToString() || result.Exists(p => p.FileName == fields[2]))
                            throw new InvalidDataException("Contenido del paquete no reconocido.");
                        result.Add(new Payload { Hash = fields[0], Resource = fields[1], FileName = fields[2] });
                    }
                }
            }
            if (result.Count != FileNames.Length) throw new InvalidDataException("Paquete incompleto.");
            return result;
        }

        private static string Digest(Stream stream)
        {
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
        }

        internal static void Verify()
        {
            foreach (Payload item in ReadManifest())
            {
                using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(item.Resource))
                {
                    if (stream == null || Digest(stream) != item.Hash)
                        throw new InvalidDataException("La verificación del paquete falló: " + item.FileName + ". Descarga otra copia.");
                }
            }
        }

        internal static string ValidateTestDirectory(string requested)
        {
            string basePath = Path.GetFullPath(Path.Combine(Path.GetTempPath(), "GPTSecurityObserver-InstallerTests"));
            string path = Path.GetFullPath(requested).TrimEnd(Path.DirectorySeparatorChar);
            if (!Path.IsPathRooted(requested) || !path.StartsWith(basePath + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("La prueba solo admite una subcarpeta de " + basePath);
            for (string current = path; current != null && current.StartsWith(basePath, StringComparison.OrdinalIgnoreCase); current = Path.GetDirectoryName(current))
            {
                if (Directory.Exists(current) && (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                    throw new ArgumentException("La carpeta de prueba no puede atravesar enlaces a otros directorios.");
                if (String.Equals(current, basePath, StringComparison.OrdinalIgnoreCase)) break;
            }
            return path;
        }

        internal static void RequireStopped(string directory)
        {
            foreach (string name in new[] { "Administrador", "Observador" })
            {
                string target = Path.GetFullPath(Path.Combine(directory, name + ".exe"));
                foreach (Process process in Process.GetProcessesByName(name))
                {
                    using (process)
                    {
                        try
                        {
                            if (String.Equals(Path.GetFullPath(process.MainModule.FileName), target, StringComparison.OrdinalIgnoreCase))
                                throw new IOException("La aplicación instalada está en uso. Detén el observador desde su administrador y cierra la interfaz antes de volver a instalar. Tus datos se conservarán.");
                        }
                        catch (Win32Exception)
                        {
                            throw new IOException("No se pudo comprobar si la aplicación está en uso. Cierra el administrador y detén el observador antes de reintentar.");
                        }
                        catch (InvalidOperationException) { /* Process exited during the check. */ }
                    }
                }
            }
        }

        internal static string Install(string directory, bool testMode, Action<string> report)
        {
            string target = testMode ? ValidateTestDirectory(directory) : Path.GetFullPath(InstallDirectory);
            if (!testMode && !String.Equals(Path.GetFullPath(directory), target, StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("Directorio de instalación no permitido.");
            if (Directory.Exists(target) && (File.GetAttributes(target) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("El directorio de instalación no puede ser un enlace a otra carpeta.");
            RequireStopped(target);
            report("Verificando los archivos incluidos…");
            Verify();
            Directory.CreateDirectory(target);
            var payload = ReadManifest();
            var pending = new Dictionary<string, string>();
            var backups = new Dictionary<string, string>();
            var committed = new List<string>();
            string transaction = Guid.NewGuid().ToString("N");
            try
            {
                foreach (Payload item in payload)
                {
                    string temporary = Path.Combine(target, ".gso-" + transaction + "-" + item.FileName + ".pending");
                    pending.Add(item.FileName, temporary);
                    report("Preparando " + item.FileName + "…");
                    using (Stream input = Assembly.GetExecutingAssembly().GetManifestResourceStream(item.Resource))
                    using (var output = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                        input.CopyTo(output);
                    using (var input = File.OpenRead(temporary))
                        if (Digest(input) != item.Hash) throw new IOException("No se pudo verificar el archivo copiado: " + item.FileName);
                }
                RequireStopped(target);
                foreach (Payload item in payload)
                {
                    string destination = Path.Combine(target, item.FileName);
                    if (File.Exists(destination))
                    {
                        string backup = Path.Combine(target, ".gso-" + transaction + "-" + item.FileName + ".backup");
                        File.Replace(pending[item.FileName], destination, backup);
                        backups.Add(item.FileName, backup);
                    }
                    else File.Move(pending[item.FileName], destination);
                    committed.Add(item.FileName);
                }
            }
            catch
            {
                for (int i = committed.Count - 1; i >= 0; --i)
                {
                    string fileName = committed[i];
                    string destination = Path.Combine(target, fileName);
                    try
                    {
                        if (backups.ContainsKey(fileName))
                        {
                            File.Replace(backups[fileName], destination, null);
                            backups.Remove(fileName);
                        }
                        else File.Delete(destination);
                    }
                    catch { /* Keep remaining backups for recovery; never erase user data. */ }
                }
                throw;
            }
            finally
            {
                foreach (string temporary in pending.Values)
                    try { if (File.Exists(temporary)) File.Delete(temporary); } catch { }
            }
            foreach (string backup in backups.Values)
                try { File.Delete(backup); } catch { }
            report("Archivos instalados y verificados.");
            return target;
        }

        internal static string CreateShortcuts(string directory)
        {
            object shell = null;
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) throw new InvalidOperationException();
                shell = Activator.CreateInstance(shellType);
                string menu = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Product);
                Directory.CreateDirectory(menu);
                string[] locations = {
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Product + ".lnk"),
                    Path.Combine(menu, Product + ".lnk")
                };
                foreach (string path in locations)
                {
                    object shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { path });
                    try
                    {
                        Type type = shortcut.GetType();
                        type.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { Path.Combine(directory, "Administrador.exe") });
                        type.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { directory });
                        type.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { "Administrador de cuentas y observador de seguridad" });
                        type.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
                    }
                    finally { Marshal.FinalReleaseComObject(shortcut); }
                }
                return null;
            }
            catch { return "No se pudieron crear todos los accesos directos. Abre Administrador.exe desde la carpeta de instalación."; }
            finally { if (shell != null) Marshal.FinalReleaseComObject(shell); }
        }
    }

    internal sealed class InstallForm : Form
    {
        private readonly Label status;
        private readonly Button install;
        private readonly Button close;
        private readonly ProgressBar progress;
        private bool busy;

        internal InstallForm()
        {
            Text = Package.Product + " · Instalador " + Package.Version;
            AutoScaleDimensions = new SizeF(96F, 96F);
            AutoScaleMode = System.Windows.Forms.AutoScaleMode.Dpi;
            ClientSize = new Size(650, 465);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(11, 16, 32);
            ForeColor = Color.FromArgb(231, 235, 249);
            Font = new Font("Segoe UI", 10);
            var title = new Label { Text = Package.Product, Font = new Font("Segoe UI", 22, FontStyle.Bold), AutoSize = false, Location = new Point(30, 25), Size = new Size(590, 50) };
            var subtitle = new Label { Text = "Administrador y observador para Windows de 64 bits", Location = new Point(32, 80), Size = new Size(590, 30), ForeColor = Color.FromArgb(168, 181, 212) };
            var details = new Label { Text = "• Incluye los programas: no necesitas instalar Python.\r\n• Necesita Google Chrome y una sesión de Windows abierta.\r\n• Conserva los datos existentes y no cierra sesiones de clientes.\r\n• Si esta PC ya está vinculada, abre directamente su panel.", Location = new Point(32, 124), Size = new Size(590, 106) };
            var path = new TextBox { Text = Package.InstallDirectory, ReadOnly = true, Location = new Point(32, 242), Size = new Size(586, 28), BackColor = Color.FromArgb(24, 32, 53), ForeColor = ForeColor, BorderStyle = BorderStyle.FixedSingle };
            status = new Label { Text = "El instalador no activa todavía el monitoreo ni el inicio automático.", Location = new Point(32, 287), Size = new Size(586, 49), ForeColor = Color.FromArgb(168, 181, 212) };
            progress = new ProgressBar { Location = new Point(32, 347), Size = new Size(586, 6), Visible = false, Style = ProgressBarStyle.Marquee };
            install = new Button { Text = "Instalar", Location = new Point(386, 386), Size = new Size(112, 38), BackColor = Color.FromArgb(115, 86, 217), ForeColor = Color.White, FlatStyle = FlatStyle.Flat };
            close = new Button { Text = "Cancelar", Location = new Point(508, 386), Size = new Size(110, 38), BackColor = Color.FromArgb(31, 41, 65), ForeColor = ForeColor, FlatStyle = FlatStyle.Flat };
            install.Click += BeginInstall;
            close.Click += delegate { Close(); };
            FormClosing += delegate(object sender, FormClosingEventArgs e) { if (busy) e.Cancel = true; };
            Controls.AddRange(new Control[] { title, subtitle, details, path, status, progress, install, close });
        }

        private void BeginInstall(object sender, EventArgs args)
        {
            busy = true;
            install.Enabled = false;
            close.Enabled = false;
            progress.Visible = true;
            var worker = new BackgroundWorker { WorkerReportsProgress = true };
            worker.DoWork += delegate(object source, DoWorkEventArgs e)
            {
                e.Result = Package.Install(Package.InstallDirectory, false, message => worker.ReportProgress(0, message));
            };
            worker.ProgressChanged += delegate(object source, ProgressChangedEventArgs e) { status.Text = (string)e.UserState; };
            worker.RunWorkerCompleted += delegate(object source, RunWorkerCompletedEventArgs e)
            {
                busy = false;
                close.Enabled = true;
                progress.Visible = false;
                if (e.Error != null)
                {
                    status.Text = e.Error.Message;
                    install.Enabled = true;
                    MessageBox.Show(this, e.Error.Message, "No se completó la instalación", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                string directory = (string)e.Result;
                string warning = Package.CreateShortcuts(directory);
                string administratorArguments = Package.AdministratorArguments(Package.DataDirectory);
                status.Text = administratorArguments.Length == 0
                    ? "Actualización completada. Se conserva la vinculación existente; se abrirá el panel principal."
                    : "Instalación completada. Sigue Guia.txt para configurar esta PC y hacer el relevo del observador.";
                close.Text = "Finalizar";
                install.Visible = false;
                if (warning != null) MessageBox.Show(this, warning, "Instalación completada", MessageBoxButtons.OK, MessageBoxIcon.Information);
                try { Process.Start(new ProcessStartInfo(Path.Combine(directory, "Administrador.exe"), administratorArguments) { WorkingDirectory = directory, UseShellExecute = false }); }
                catch { MessageBox.Show(this, "Abre GPT Security Observer desde el escritorio para continuar.", "Configuración pendiente", MessageBoxButtons.OK, MessageBoxIcon.Information); }
            };
            worker.RunWorkerAsync();
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                if (args.Length == 1 && args[0] == "/verificar")
                {
                    Package.Verify();
                    Console.WriteLine("OK: 3 recursos verificados mediante SHA256.");
                    return 0;
                }
                if (args.Length == 2 && args[0] == "/test-install")
                {
                    string target = Package.Install(args[1], true, Console.WriteLine);
                    Console.WriteLine("OK: instalación de prueba sin accesos directos, inicio automático ni ejecución: " + target);
                    return 0;
                }
                if (args.Length != 0) throw new ArgumentException("Parámetros no reconocidos.");
                if (!Environment.Is64BitOperatingSystem) throw new PlatformNotSupportedException("Este instalador necesita Windows de 64 bits.");
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new InstallForm());
                return 0;
            }
            catch (Exception error)
            {
                if (args.Length == 0) MessageBox.Show(error.Message, "GPT Security Observer", MessageBoxButtons.OK, MessageBoxIcon.Error);
                else Console.Error.WriteLine(error.Message);
                return 1;
            }
        }
    }
}
