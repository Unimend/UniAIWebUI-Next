using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

// The preview is never navigated in the authenticated workspace WebView.
// It has a separate, short-lived profile, no host objects and no bridge.
internal sealed class PageView : Form {
    public class Step { public string click {get;set;} public string expect {get;set;} }
    public class Request { public string url {get;set;} public Step[] steps {get;set;} }
    readonly Request input;
    readonly bool inspect;
    readonly WebView2 view = new WebView2();
    static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength=32768, RecursionLimit=12 };
    bool navigate;
    int result=1;
    PageView(Request request, bool check){
        input=request;
        inspect=check;
        Text="UniAI · 项目预览";
        StartPosition=FormStartPosition.CenterScreen;
        ClientSize=new Size(1120,750);
        BackColor=Color.FromArgb(18,18,18);
        view.Dock=DockStyle.Fill;
        Controls.Add(view);
        if(inspect){ShowInTaskbar=false;Opacity=0;FormBorderStyle=FormBorderStyle.None;}
        Shown+=Open;
    }
    static void Emit(string line){ Console.Out.WriteLine(line);Console.Out.Flush(); }
    async Task LoadPage(CoreWebView2 c){
        var loaded=new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        EventHandler<CoreWebView2NavigationCompletedEventArgs> done=(s,e)=>loaded.TrySetResult(e.IsSuccess && c.Source==input.url);
        c.NavigationCompleted+=done;
        try{
            navigate=true;
            c.Navigate(input.url);
            if(await Task.WhenAny(loaded.Task,Task.Delay(10500))!=loaded.Task || !await loaded.Task)
                throw new IOException("Preview load failed");
        }finally{c.NavigationCompleted-=done;}
    }
    async Task<Dictionary<string,object>> Sample(CoreWebView2 c,int width,int height,string source){
        string metrics=json.Serialize(new {width=width,height=height,deviceScaleFactor=1,mobile=false});
        await c.CallDevToolsProtocolMethodAsync("Emulation.setDeviceMetricsOverride",metrics);
        await LoadPage(c);
        await Task.Delay(800);
        var args=new {expression=source+"\n("+json.Serialize(input.steps)+")",awaitPromise=true,returnByValue=true};
        var raw=await c.CallDevToolsProtocolMethodAsync("Runtime.evaluate",json.Serialize(args));
        var response=json.Deserialize<Dictionary<string,object>>(raw);
        var item=(Dictionary<string,object>)response["result"];
        var data=(Dictionary<string,object>)item["value"];
        var clean=new Dictionary<string,object>();
        foreach(string key in new [] {"width","height","scrollWidth","controls","headings","brokenImages","errors","passed","fault"}){
            var value=data[key];
            if(!(value is int) || (int)value<0 || (int)value>100000000)throw new IOException("Invalid page measurement");
            clean[key]=value;
        }
        foreach(string key in new [] {"meaningful","overflow"})clean[key]=(bool)data[key];
        if((int)clean["width"]!=width || (int)clean["height"]!=height || (int)clean["passed"]>input.steps.Length ||
            (int)clean["fault"]>3)throw new IOException("Incomplete viewport check");
        return clean;
    }
    async void ParentLifetime(){
        try { await Task.Run(()=>Console.In.ReadLine()); }catch{}
        if(!IsDisposed)Close();
    }
    async void Open(object sender,EventArgs args){
        try{
            ParentLifetime();
            CoreWebView2Environment.SetLoaderDllFolderPath(AppDomain.CurrentDomain.BaseDirectory);
            var env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(Directory.GetCurrentDirectory(),"profile"));
            var options=env.CreateCoreWebView2ControllerOptions();
            options.IsInPrivateModeEnabled=true;
            await view.EnsureCoreWebView2Async(env,options);
            var c=view.CoreWebView2;
            var trusted=new Uri(input.url);
            c.Settings.AreDevToolsEnabled=false;
            c.Settings.AreDefaultContextMenusEnabled=false;
            c.Settings.AreHostObjectsAllowed=false;
            c.Settings.AreBrowserAcceleratorKeysEnabled=false;
            c.Settings.IsWebMessageEnabled=false;
            c.Settings.IsPasswordAutosaveEnabled=false;
            c.Settings.IsGeneralAutofillEnabled=false;
            c.Settings.IsBuiltInErrorPageEnabled=false;
            c.Settings.AreDefaultScriptDialogsEnabled=false;
            c.Settings.IsStatusBarEnabled=false;
            c.Settings.IsSwipeNavigationEnabled=false;
            c.ScriptDialogOpening+=(s,e)=>{};
            c.PermissionRequested+=(s,e)=>{e.State=CoreWebView2PermissionState.Deny;};
            c.DownloadStarting+=(s,e)=>{e.Cancel=true;};
            c.NewWindowRequested+=(s,e)=>{e.Handled=true;};
            c.NavigationStarting+=(s,e)=>{
                if(!navigate || e.Uri!=input.url || e.IsRedirected)e.Cancel=true;
                else navigate=false;
            };
            c.FrameNavigationStarting+=(s,e)=>{e.Cancel=true;};
            c.LaunchingExternalUriScheme+=(s,e)=>{e.Cancel=true;};
            c.AddWebResourceRequestedFilter("*",CoreWebView2WebResourceContext.All);
            c.WebResourceRequested+=(s,e)=>{
                Uri uri;
                if(!Uri.TryCreate(e.Request.Uri,UriKind.Absolute,out uri) ||
                    (uri.Scheme!="data" && (uri.Scheme!="http" || uri.Host!="127.0.0.1" || uri.Port!=trusted.Port ||
                    !String.IsNullOrEmpty(uri.UserInfo) || e.Request.Method!="GET")))
                    e.Response=env.CreateWebResourceResponse(null,403,"Blocked","");
            };
            if(inspect){
                await c.AddScriptToExecuteOnDocumentCreatedAsync(
                    "window.__uniaiPageProblems=0;window.addEventListener('error',()=>{window.__uniaiPageProblems++},true);"+
                    "window.addEventListener('unhandledrejection',()=>{window.__uniaiPageProblems++});");
                string source;
                using(var stream=typeof(PageView).Assembly.GetManifestResourceStream("metrics.js"))
                using(var reader=new StreamReader(stream,Encoding.UTF8))source=reader.ReadToEnd();
                var samples=new List<Dictionary<string,object>>();
                samples.Add(await Sample(c,1280,820,source));
                samples.Add(await Sample(c,390,844,source));
                Emit(json.Serialize(new {samples=samples}));
                result=0;
                Close();
            }else{
                await LoadPage(c);
                result=0;
                Emit("READY");
            }
        }catch(Exception ex){
            string detail=(ex.Message??"").Replace("\r"," ").Replace("\n"," ").Trim();
            if(detail.Length>160)detail=detail.Substring(0,160);
            Console.Error.WriteLine("PageView: "+ex.GetType().Name+(detail.Length>0?" - "+detail:""));
            result=1;
            if(!IsDisposed)Close();
        }
    }
    [STAThread] static int Main(string[] args){
        try{
            if(args.Length!=1 || (args[0]!="--inspect" && args[0]!="--display"))return 2;
            Console.SetIn(new StreamReader(Console.OpenStandardInput(),new UTF8Encoding(false)));
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)));
            string line=Console.In.ReadLine();
            if(line==null || line.Length>16384)return 2;
            var req=json.Deserialize<Request>(line);
            if(!Regex.IsMatch(req.url,@"\Ahttp://127\.0\.0\.1:[1-9][0-9]{3,4}/\?preview=[0-9a-f]{32}\z")||
                new Uri(req.url).Port<=1024 || req.steps.Length>6)return 2;
            foreach(var step in req.steps)if(String.IsNullOrWhiteSpace(step.click)||String.IsNullOrWhiteSpace(step.expect)||
                step.click.Length>80||step.expect.Length>80)return 2;
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using(var page=new PageView(req,args[0]=="--inspect")){
                Application.Run(page);
                return page.result;
            }
        }catch{return 1;}
    }
}
