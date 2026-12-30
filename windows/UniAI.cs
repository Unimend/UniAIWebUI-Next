using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly:AssemblyTitle("UniAI")]
[assembly:AssemblyDescription("UniAIWebUI Next - Windows desktop")]
[assembly:AssemblyVersion("0.4.0.0")]
[assembly:AssemblyInformationalVersion("0.4.0-win-preview.2")]

internal static class Program {
    internal static readonly string Folder = AppDomain.CurrentDomain.BaseDirectory;
    internal static readonly string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    internal static readonly string Data = Path.Combine(Local, "UniAIWebUI-Next");
    internal static readonly string Runtime = Path.Combine(Folder, "UniAI-Runtime");
    internal static bool Test;
    internal static EventWaitHandle ShowWindow;

    [STAThread]
    static int Main(string[] args) {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Test = args.Length == 1 && args[0] == "--smoke" && Environment.GetEnvironmentVariable("GITHUB_ACTIONS") == "true";
        string name = @"Local\UniAIWebUINext-" + WindowsIdentity.GetCurrent().User.Value;
        bool first;
        using (var mutex = new Mutex(true, name, out first))
        using (ShowWindow = new EventWaitHandle(false, EventResetMode.AutoReset, name + "-Show")) {
            if (!first) { ShowWindow.Set(); return Test ? 2 : 0; }
            try {
                if (String.IsNullOrEmpty(Local) || !Environment.Is64BitProcess ||
                    !File.Exists(Path.Combine(Runtime, "node.exe")) || !File.Exists(Path.Combine(Folder, @"app\src\windows\host.js")))
                    throw new Exception("请将整个压缩包解压到本机文件夹，再从文件夹中打开 UniAI.exe。");
                ProtectData();
                using (var window = new DeskWindow()) Application.Run(window);
                return Environment.ExitCode;
            } catch (Exception e) {
                Report(e.Message);
                return 1;
            }
        }
    }
    internal static void Report(string message) {
        if (Test) File.AppendAllText(Path.Combine(Path.GetTempPath(), "uniai-check.txt"), message + Environment.NewLine);
        else MessageBox.Show(message, "UniAI", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }
    static void ProtectData() {
        if (Test && Directory.Exists(Data)) throw new Exception("Smoke test requires an empty runner profile.");
        var me = WindowsIdentity.GetCurrent().User;
        var system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var admins = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
        if (!Directory.Exists(Data)) {
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            acl.SetOwner(me);
            foreach (var sid in new [] {me, system, admins}) acl.AddAccessRule(new FileSystemAccessRule(
                sid, FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));
            Directory.CreateDirectory(Data, acl);
        }
        var error = new Exception("用户数据目录必须是独立的本地目录，并且只允许当前用户和系统管理员访问。");
        if ((File.GetAttributes(Data) & FileAttributes.ReparsePoint) != 0) throw error;
        var security = Directory.GetAccessControl(Data);
        if (!security.AreAccessRulesProtected || !me.Equals(security.GetOwner(typeof(SecurityIdentifier)))) throw error;
        foreach (FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            var sid = rule.IdentityReference;
            if (rule.AccessControlType == AccessControlType.Allow && !me.Equals(sid) && !system.Equals(sid) && !admins.Equals(sid)) throw error;
        }
        foreach (string part in new [] {"WebView2","components","UniAI-Data","jobs","pages"}) {
            string p = Path.Combine(Data, part);
            if (Directory.Exists(p) && (File.GetAttributes(p) & FileAttributes.ReparsePoint) != 0) throw error;
        }
    }
}

internal sealed class DeskWindow : Form {
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minWorking, maxWorking;
        public uint processes;
        public UIntPtr affinity;
        public uint priority, scheduling;
        public ulong readCount, writeCount, otherCount, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits info, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    string home = "http://127.0.0.1:4397/";
    readonly Label status = new Label();
    readonly WebView2 view = new WebView2();
    readonly NotifyIcon tray = new NotifyIcon();
    readonly System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer();
    readonly TaskCompletionSource<string> start = new TaskCompletionSource<string>();
    Process runtime;
    IntPtr job = IntPtr.Zero;
    bool quitting, finished, failed;
    readonly TaskCompletionSource<bool> background = new TaskCompletionSource<bool>();
    string token;

    public DeskWindow() {
        Text = "UniAI";
        AutoScaleMode = AutoScaleMode.Dpi;
        StartPosition = FormStartPosition.CenterScreen;
        Size = new Size(1260, 840);
        MinimumSize = new Size(760, 550);
        BackColor = Color.FromArgb(18, 18, 18);
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        status.Dock = DockStyle.Fill;
        status.Text = "UniAI   ·   正在打开工作台";
        status.ForeColor = Color.White;
        status.TextAlign = ContentAlignment.MiddleCenter;
        status.Font = new Font("Segoe UI", 13);
        view.Dock = DockStyle.Fill;
        view.DefaultBackgroundColor = BackColor;
        view.Visible = false;
        Controls.Add(view);
        Controls.Add(status);
        tray.Icon = Icon;
        tray.Text = "UniAI  ·  双击打开工作台";
        var menu = new ContextMenuStrip();
        menu.Items.Add("打开工作台", null, (s,e)=>Restore());
        menu.Items.Add("退出", null, (s,e)=>ExitWhenIdle());
        tray.ContextMenuStrip = menu;
        tray.DoubleClick += (s,e)=>Restore();
        tray.Visible = !Program.Test;
        poll.Interval = 400;
        poll.Tick += (s,e)=>{ if (Program.ShowWindow.WaitOne(0)) Restore(); };
        poll.Start();
        Shown += Open;
        FormClosing += (s,e)=>{
            if (!finished && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; ExitWhenIdle(); }
        };
        FormClosed += (s,e)=>{
            poll.Dispose();
            tray.Visible = false;
            tray.Dispose();
            if (runtime != null) runtime.Dispose();
            if (job != IntPtr.Zero) { CloseHandle(job); job = IntPtr.Zero; }
        };
    }
    void Restore() {
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
    }
    void ExitWhenIdle() {
        if (quitting || finished) return;
        quitting = true;
        try {
            if (runtime != null && !runtime.HasExited) { runtime.StandardInput.WriteLine("quit"); return; }
        } catch (IOException) {}
        finished = true;
        Close();
    }
    void Fail(string reason) {
        if (failed || finished) return;
        failed = true;
        Environment.ExitCode = 1;
        Program.Report(reason);
        ExitWhenIdle();
    }
    void Post(Action action) {
        try { if (!IsDisposed && IsHandleCreated) BeginInvoke(action); } catch (InvalidOperationException) {}
    }
    void StartRuntime() {
        var p = new ProcessStartInfo(Path.Combine(Program.Runtime, "node.exe"),
            @"--disable-warning=ExperimentalWarning src\windows\host.js");
        p.WorkingDirectory = Path.Combine(Program.Folder, "app");
        p.UseShellExecute = false;
        p.CreateNoWindow = true;
        p.RedirectStandardInput = p.RedirectStandardOutput = p.RedirectStandardError = true;
        p.StandardOutputEncoding = p.StandardErrorEncoding = new UTF8Encoding(false);
        p.EnvironmentVariables.Clear();
        foreach (string key in new [] {"SystemRoot","WINDIR","TEMP","TMP","USERPROFILE","APPDATA","ProgramData",
            "SystemDrive","ProgramFiles","ProgramFiles(x86)","CommonProgramFiles","COMPUTERNAME","USERNAME","USERDOMAIN"}) {
            var value = Environment.GetEnvironmentVariable(key);
            if (!String.IsNullOrEmpty(value)) p.EnvironmentVariables[key] = value;
        }
        p.EnvironmentVariables["LOCALAPPDATA"] = Program.Local;
        p.EnvironmentVariables["PATH"] = Environment.SystemDirectory;
        p.EnvironmentVariables["UNIAI_DESKTOP"] = "1";
        runtime = new Process { StartInfo = p, EnableRaisingEvents = true };
        runtime.OutputDataReceived += (s,e)=>{
            var line = e.Data;
            if (line == null) return;
            if (line.StartsWith("READY ")) start.TrySetResult(line.Substring(6));
            if (line.StartsWith("ERROR ")) Post(()=>Fail(line.Substring(6)));
            if (line == "BUSY") Post(()=>{
                quitting = false;
                Hide();
                if (Program.Test) background.TrySetResult(true);
                else tray.ShowBalloonTip(5000, "UniAI 仍在工作", "任务或登录尚未结束。双击托盘图标即可返回。", ToolTipIcon.Info);
            });
        };
        runtime.ErrorDataReceived += (s,e)=>{ if (Program.Test && !String.IsNullOrEmpty(e.Data)) Program.Report(e.Data); };
        runtime.Exited += (s,e)=>Post(()=>{
            if (!quitting && !failed) { Fail("本地任务服务已停止。请检查文件是否解压完整，再重新打开 UniAI。"); return; }
            finished = true;
            Close();
        });
        if (!runtime.Start()) throw new Exception("未能打开内置任务服务。");
        try {
            IntPtr hJob = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
            if (hJob != IntPtr.Zero) {
                var info = new Limits();
                info.flags = 0x2000;
                if (SetInformationJobObject(hJob, 9, ref info, Marshal.SizeOf(typeof(Limits))) &&
                    AssignProcessToJobObject(hJob, runtime.Handle)) {
                    job = hJob;
                } else {
                    CloseHandle(hJob);
                }
            }
        } catch {}
        runtime.BeginOutputReadLine();
        runtime.BeginErrorReadLine();
    }

    async Task WaitFor(string condition, string step) {
        for (int i=0; i<120; i++) {
            if (await view.CoreWebView2.ExecuteScriptAsync("!!(" + condition + ")")=="true") return;
            await Task.Delay(120);
        }
        throw new Exception("Desktop check timed out at " + step);
    }
    // The smoke switch only works on the fresh hosted profile checked in Main.
    // Exercise normal controls in the packaged WebView. Never click a provider.
    async Task CheckDesktop() {
        var c = view.CoreWebView2;
        await WaitFor("document.querySelector('#current')?.innerText.includes('离线演练') && document.querySelector('#feed [data-op=practice]')", "offline selector");
        Program.Report("PASS Windows WebView2 rendered the connected workspace.");
        await c.ExecuteScriptAsync("document.querySelector('#feed [data-op=practice]').click()");
        await WaitFor("document.querySelector('#type')?.textContent==='项目管家' && document.querySelector('#feed [data-op=suggest]')", "practice folder");
        await c.ExecuteScriptAsync("(()=>{const box=document.querySelector('#text');box.value='创建一个名为「夏夜」的网页';box.dispatchEvent(new Event('input',{bubbles:true}))})()");
        await WaitFor("!document.querySelector('#send').disabled","send");
        await c.ExecuteScriptAsync("document.querySelector('#send').click()");
        await WaitFor("document.querySelector('#feed article') && !document.querySelector('#stop').hidden","running work");
        ExitWhenIdle();
        if (await Task.WhenAny(background.Task,Task.Delay(5000)) != background.Task || Visible)
            throw new Exception("Expected task to keep running with the window hidden.");
        Restore();
        Program.Report("PASS closing during an active task hid the window and the task continued.");
        await WaitFor("document.querySelector('.proposal [data-op=reject]') && document.querySelector('.proposal [data-op=preview]')","approval");
        await c.ExecuteScriptAsync("document.querySelector('.proposal [data-op=preview]').click()");
        await WaitFor("document.querySelector('#drawer iframe')?.srcdoc.includes('夏夜')", "HTML preview");
        Program.Report("PASS Windows UI opened a practice project, submitted a request and rendered the page preview.");
        await c.ExecuteScriptAsync("document.querySelector('#drawer [data-op=close]').click();document.querySelector('.proposal [data-op=diff]').click()");
        await WaitFor("document.querySelector('#drawer [data-op=approve]')","review");
        await c.ExecuteScriptAsync("document.querySelector('#drawer [data-op=approve]').click()");
        await WaitFor("document.querySelector('article[data-state=done] .proposal [data-op=reveal]')","publication and manager close");
        string[] results = Directory.GetFiles(Path.Combine(Program.Data, @"UniAI-Data\practice"), "index.html", SearchOption.AllDirectories);
        if (results.Length!=1 || !File.ReadAllText(results[0]).Contains("<h1>夏夜</h1>")) throw new Exception("Missing approved project file.");
        Program.Report("PASS Windows UI approved the exact preview and verified the resulting project file.");
        await c.ExecuteScriptAsync("document.querySelector('#tools [data-op=project-tools]').click()");
        await WaitFor("document.querySelectorAll('.project-panel [data-op=project-run]').length===9","engineering panel");
        await c.ExecuteScriptAsync("document.querySelector('.project-panel [data-tool=preview]').click()");
        await WaitFor("document.querySelector('.project-panel [data-op=project-show]')","preview open button");
        await c.ExecuteScriptAsync("document.querySelector('.project-panel [data-op=project-show]').click()");
        await WaitFor("document.querySelector('.project-panel [data-op=project-close]')","preview close button");
        await Task.Delay(2000);
        await c.ExecuteScriptAsync("document.querySelector('.project-panel [data-op=project-close]').click()");
        await WaitFor("!document.querySelector('.project-preview') && document.querySelector('.project-panel [data-tool=browser]:enabled')","preview shutdown");
        await c.ExecuteScriptAsync("document.querySelector('.project-panel [data-tool=browser]').click()");
        await WaitFor("document.querySelector('.project-result pre')?.textContent.includes('390 ×')","WebView2 project check");
        Program.Report("PASS Windows UI opened engineering tools and checked both viewports.");
        // Only this run's newly created practice workspace, never a folder
        // passed by the environment or a path from a user's project.
        string practice=Path.GetDirectoryName(results[0]);
        using(var file=new FileStream(Path.Combine(practice,"package.json"),FileMode.CreateNew,FileAccess.Write))
        using(var writer=new StreamWriter(file,new UTF8Encoding(false)))
            writer.Write("{\"name\":\"ui-demo\",\"version\":\"1.0.0\",\"scripts\":{\"test\":\"node check.cjs\"}}");
        using(var file=new FileStream(Path.Combine(practice,"check.cjs"),FileMode.CreateNew,FileAccess.Write))
        using(var writer=new StreamWriter(file,new UTF8Encoding(false)))
            writer.Write("const fs=require('node:fs');if(!fs.readFileSync('index.html','utf8').includes('夏夜'))process.exit(1);fs.writeFileSync('task-only.txt','copy');console.log('PROJECT-TEST-PASS')");
        await c.ExecuteScriptAsync("document.querySelector('.project-panel [data-tool=test]').click()");
        await WaitFor("document.querySelector('.project-result pre')?.textContent.includes('PROJECT-TEST-PASS')","running npm test from the project panel");
        if(File.Exists(Path.Combine(practice,"task-only.txt")))throw new Exception("Script wrote to the source project.");
        Program.Report("PASS packaged UI ran npm test in a private copy and preserved the practice folder.");
    }
    async void Open(object sender, EventArgs args) {
        try {
            CoreWebView2Environment.SetLoaderDllFolderPath(Program.Runtime);
            StartRuntime();
            var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Program.Data,"WebView2"));
            await view.EnsureCoreWebView2Async(environment);
            if (await Task.WhenAny(start.Task, Task.Delay(25000)) != start.Task) throw new Exception("工作台启动超时，请重新打开。");
            string readyPayload = await start.Task;
            string[] parts = readyPayload.Split(' ');
            if (parts.Length < 1 || parts.Length > 2 || parts[0].Length != 64) throw new Exception("无法确认本机工作台。");
            token = parts[0];
            if (parts.Length == 2) {
                int actualPort;
                if (!Int32.TryParse(parts[1], out actualPort) || actualPort <= 1024 || actualPort > 65535)
                    throw new Exception("无法确认本机工作台端口。");
                home = "http://127.0.0.1:" + actualPort + "/";
            }
            var c = view.CoreWebView2;
            c.Settings.AreDevToolsEnabled = false;
            c.Settings.AreHostObjectsAllowed = false;
            c.Settings.IsWebMessageEnabled = false;
            c.Settings.IsStatusBarEnabled = false;
            c.Settings.IsBuiltInErrorPageEnabled = false;
            c.Settings.IsSwipeNavigationEnabled = false;
            c.Settings.AreDefaultContextMenusEnabled = false;
            c.Settings.IsPasswordAutosaveEnabled = false;
            c.Settings.IsGeneralAutofillEnabled = false;
            c.NavigationStarting += (s,e)=>{if (!e.Uri.StartsWith(home, StringComparison.Ordinal)) e.Cancel = true;};
            c.NewWindowRequested += (s,e)=>{
                e.Handled = true;
                if (String.IsNullOrEmpty(e.Uri)) return;
                if (e.Uri.StartsWith(home, StringComparison.Ordinal)) {
                    view.Source = new Uri(e.Uri);
                } else if (!Program.Test && e.Uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) {
                    try { Process.Start(e.Uri); } catch {}
                }
            };
            c.PermissionRequested += (s,e)=>{
                if (e.PermissionKind == CoreWebView2PermissionKind.ClipboardRead &&
                    e.Uri != null && e.Uri.StartsWith(home, StringComparison.Ordinal))
                    e.State = CoreWebView2PermissionState.Allow;
                else
                    e.State = CoreWebView2PermissionState.Deny;
            };
            c.DownloadStarting += (s,e)=>{
                if (e.DownloadOperation == null || String.IsNullOrEmpty(e.DownloadOperation.Uri) ||
                    !e.DownloadOperation.Uri.StartsWith("blob:" + home, StringComparison.Ordinal))
                    e.Cancel = true;
            };
            c.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            c.WebResourceRequested += (s,e)=>{
                string url = e.Request.Uri;
                if (url.StartsWith(home, StringComparison.Ordinal)) e.Request.Headers.SetHeader("X-UniAI-Window", token);
                else if (url.StartsWith("http:", StringComparison.OrdinalIgnoreCase) || url.StartsWith("https:", StringComparison.OrdinalIgnoreCase))
                    e.Response = environment.CreateWebResourceResponse(null, 403, "Blocked", "");
            };
            c.NavigationCompleted += (s,e)=>{
                if (!e.IsSuccess) { if (!quitting) Fail("窗口加载失败 · " + e.WebErrorStatus); return; }
                status.Hide();
                view.Show();
                view.BringToFront();
                view.Focus();
            };
            view.Source = new Uri(home);
            if (Program.Test) {
                await CheckDesktop();
                Program.Report("Desktop tasks settled. Requesting idle shutdown.");
                ExitWhenIdle();
            }
        } catch (WebView2RuntimeNotFoundException) {
            if (!Program.Test && MessageBox.Show("此电脑缺少 Microsoft Edge WebView2。打开微软官方下载页面吗？安装 Evergreen Runtime 后再打开 UniAI。",
                "UniAI", MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes)
                Process.Start("https://developer.microsoft.com/microsoft-edge/webview2/#download-section");
            Environment.ExitCode=1;
            ExitWhenIdle();
        } catch (Exception e) { if (!quitting && !finished) Fail(e.Message); }
    }
}
