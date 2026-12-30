using System;
using System.IO;
using System.Text;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Diagnostics;
using System.Collections.Generic;

// Compatibility backend for machines without the native Codex MXC backend.
// Only temporary task directories get grants. No account, firewall policy,
// privilege elevation or process-wide ACL change. All descendants belong to
// one Job, including shell processes and the Vite/esbuild worker.
internal static class ProjectHost {
    const uint ExtendedStartup = 0x80000, NoWindow = 0x08000000;
    const int SecurityCapabilities = 0x20009, JobList = 0x2000D, StartHandles = 0x100;
    [StructLayout(LayoutKind.Sequential)]
    struct Capabilities {
        public IntPtr sid, capabilities;
        public uint count, reserved;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Startup {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x,y,width,height,cols,rows,fill,flags;
        public short show, bytes;
        public IntPtr data, input, output, error, attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {public IntPtr process,thread; public int pid,tid;}
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long processTime,jobTime;
        public uint flags;
        public UIntPtr minWorking,maxWorking;
        public uint processes;
        public UIntPtr affinity;
        public uint priority,scheduling;
        public ulong readCount,writeCount,otherCount,readBytes,writeBytes,otherBytes;
        public UIntPtr processMemory,jobMemory,peakProcess,peakJob;
    }
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)]
    static extern int CreateAppContainerProfile(string name,string display,string description,IntPtr caps,int count,out IntPtr sid);
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)]
    static extern int DeleteAppContainerProfile(string name);
    [DllImport("advapi32.dll")]static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernel32.dll",SetLastError=true)]static extern IntPtr CreateJobObject(IntPtr attributes,IntPtr name);
    [DllImport("kernel32.dll",SetLastError=true)]static extern bool SetInformationJobObject(IntPtr job,int kind,ref Limits info,int size);
    [DllImport("kernel32.dll",SetLastError=true)]static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
    [DllImport("kernel32.dll",SetLastError=true)]static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr key,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
    [DllImport("kernel32.dll")]static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)]
    static extern bool CreateProcess(string file,StringBuilder command,IntPtr psa,IntPtr tsa,bool inherit,uint flags,IntPtr env,string cwd,ref Startup startup,out ProcessInfo result);
    [DllImport("kernel32.dll")]static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll")]static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]static extern uint WaitForSingleObject(IntPtr handle,uint ms);
    [DllImport("kernel32.dll",SetLastError=true)]static extern bool GetExitCodeProcess(IntPtr process,out int code);
    [DllImport("kernel32.dll",SetLastError=true)]static extern bool TerminateJobObject(IntPtr job,uint code);
    static void Require(bool ok,string step) {
        if(!ok)throw new Win32Exception(Marshal.GetLastWin32Error(),step+" ("+Marshal.GetLastWin32Error()+")");
    }
    static void Folder(string dir){
        if(!Directory.Exists(dir) || (File.GetAttributes(dir)&FileAttributes.ReparsePoint)!=0)
            throw new IOException("Invalid task folder.");
    }
    static void Grant(string dir,SecurityIdentifier sid,FileSystemRights rights,bool children) {
        Folder(dir);
        var acl=Directory.GetAccessControl(dir);
        var inherit=children?InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit:InheritanceFlags.None;
        acl.AddAccessRule(new FileSystemAccessRule(sid,rights,inherit,PropagationFlags.None,AccessControlType.Allow));
        Directory.SetAccessControl(dir,acl);
    }
    static string Quote(string arg){
        if(arg.IndexOfAny(new [] {'\0','\r','\n','"'})>=0)throw new ArgumentException("Invalid parameter");
        return "\""+arg+new string('\\',arg.Length-arg.TrimEnd('\\').Length)+"\"";
    }
    static int Run(string root,string exe,string[] args,IntPtr sid) {
        var id=new SecurityIdentifier(sid);
        Grant(root,id,FileSystemRights.ReadAndExecute,false);
        Grant(Path.Combine(root,"tools"),id,FileSystemRights.ReadAndExecute,true);
        foreach(string name in new [] {"work","home","tmp"})Grant(Path.Combine(root,name),id,FileSystemRights.Modify,true);
        var command=new StringBuilder(Quote(exe));
        for(int i=1;i<args.Length;i++)command.Append(" "+Quote(args[i]));
        var start=new Startup{size=Marshal.SizeOf(typeof(Startup)),flags=StartHandles,input=GetStdHandle(-10),output=GetStdHandle(-11),error=GetStdHandle(-12)};
        var result=new ProcessInfo();
        var limits=new Limits {flags=0x2000|0x8|0x200,processes=64,jobMemory=new UIntPtr(2147483648UL)};
        IntPtr job=CreateJobObject(IntPtr.Zero,IntPtr.Zero),listSize=IntPtr.Zero,list=IntPtr.Zero;
        IntPtr caps=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Capabilities))),jobs=Marshal.AllocHGlobal(IntPtr.Size);
        bool initialized=false;
        try {
            Require(job!=IntPtr.Zero,"job");
            Require(SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(typeof(Limits))),"job policy");
            InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref listSize);
            list=Marshal.AllocHGlobal(listSize);
            Require(InitializeProcThreadAttributeList(list,2,0,ref listSize),"attributes");
            initialized=true;
            Marshal.StructureToPtr(new Capabilities{sid=sid},caps,false);
            Require(UpdateProcThreadAttribute(list,0,(IntPtr)SecurityCapabilities,caps,(IntPtr)Marshal.SizeOf(typeof(Capabilities)),IntPtr.Zero,IntPtr.Zero),"isolation");
            Marshal.WriteIntPtr(jobs,job);
            Require(UpdateProcThreadAttribute(list,0,(IntPtr)JobList,jobs,(IntPtr)IntPtr.Size,IntPtr.Zero,IntPtr.Zero),"job tree");
            start.attributes=list;
            Environment.SetEnvironmentVariable("LOCALAPPDATA",Path.Combine(root,"home"));
            Require(CreateProcess(exe,command,IntPtr.Zero,IntPtr.Zero,true,NoWindow|ExtendedStartup,IntPtr.Zero,Path.Combine(root,"work"),ref start,out result),"AppContainer launch");
            var clock=Stopwatch.StartNew();
            while(true) {
                uint wait=WaitForSingleObject(result.process,100);
                if(wait==0)break;
                if(wait!=258 || clock.Elapsed.TotalSeconds>700)throw new TimeoutException("Task deadline reached.");
                if(File.Exists(Path.Combine(root,"stop")))return 130;
            }
            int code;
            Require(GetExitCodeProcess(result.process,out code),"exit code");
            return code;
        } finally {
            if(job!=IntPtr.Zero){TerminateJobObject(job,1);CloseHandle(job);}
            if(result.process!=IntPtr.Zero)CloseHandle(result.process);
            if(result.thread!=IntPtr.Zero)CloseHandle(result.thread);
            if(initialized)DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(list); Marshal.FreeHGlobal(caps); Marshal.FreeHGlobal(jobs);
        }
    }
    static int Main(string[] args) {
        try{
            string root=Directory.GetCurrentDirectory();
            string parent=Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA"),"UniAIWebUI-Next","jobs");
            if(args.Length<1 || !String.Equals(Path.GetDirectoryName(root),parent,StringComparison.OrdinalIgnoreCase) ||
                !System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(root),@"^uniai-tools-[A-Za-z0-9_-]{6,36}$"))
                throw new Exception("Expected an independent UniAI task folder.");
            Folder(parent); Folder(root);
            string relative;
            switch(args[0]){
                case "node": relative="node.exe";break;
                case "git": relative=@"git\cmd\git.exe";break;
                case "unity": relative=@"unity\NetCoreRuntime\dotnet.exe";break;
                default: throw new Exception("Unknown project operation.");
            }
            string executable=Path.Combine(root,"tools",relative);
            string name="UniAI.Task."+Guid.NewGuid().ToString("N");
            IntPtr sid;
            int hr=CreateAppContainerProfile(name,"UniAI Project","Isolated project task",IntPtr.Zero,0,out sid);
            if(hr!=0)throw new Exception("AppContainer profile: "+hr);
            try{return Run(root,executable,args,sid);}
            finally {FreeSid(sid);DeleteAppContainerProfile(name);}
        }catch(Exception e){Console.Error.WriteLine("UniAI project isolation: "+e.Message);return 125;}
    }
}
