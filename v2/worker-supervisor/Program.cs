using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;

internal static class Program
{
    private const uint Suspended = 0x4, ExtendedStartup = 0x80000, NoWindow = 0x08000000;
    private const uint KillOnClose = 0x2000, UseStdHandles = 0x100;
    private static readonly IntPtr HandleList = (IntPtr)0x20002, JobList = (IntPtr)0x2000D;

    private static async Task<int> Main(string[] args)
    {
        if (args is ["--version"]) { Console.WriteLine("Agent Commons worker supervisor 1"); return 0; }
        if (!OperatingSystem.IsWindows() || args.Length < 4 || !Guid.TryParseExact(args[0], "N", out _) ||
            !uint.TryParse(args[1], out var parent)) return 125;
        try
        {
            using var pipe = new NamedPipeServerStream("ac-worker-" + args[0], PipeDirection.InOut,
                1, PipeTransmissionMode.Byte, PipeOptions.CurrentUserOnly | PipeOptions.Asynchronous);
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            await pipe.WaitForConnectionAsync(deadline.Token);
            Check(GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out var client));
            if (client != parent) throw new InvalidOperationException("Unexpected control-pipe client.");
            var disconnected = pipe.ReadAsync(new byte[1].AsMemory()).AsTask();
            return await Run(args[2], args[3], args[4..], pipe, disconnected);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("AC worker containment failed: " + error.Message);
            return 125;
        }
    }

    private static async Task<int> Run(string cwd, string file, string[] args, NamedPipeServerStream pipe, Task disconnected)
    {
        var job = CreateJobObject(IntPtr.Zero, null);
        Check(job != IntPtr.Zero);
        IntPtr attributes = IntPtr.Zero, jobBuffer = IntPtr.Zero, stdBuffer = IntPtr.Zero;
        bool initialized = false;
        ProcessInfo process = default;
        try
        {
            var limits = new ExtendedLimits { Basic = new BasicLimits { Flags = KillOnClose } };
            Check(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf<ExtendedLimits>()));
            var std = new[] { GetStdHandle(-10), GetStdHandle(-11), GetStdHandle(-12) };
            var inherited = std.Distinct().ToArray();
            foreach (var handle in inherited) Check(SetHandleInformation(handle, 1, 1));

            nuint size = 0;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            attributes = Marshal.AllocHGlobal(checked((int)size));
            Check(InitializeProcThreadAttributeList(attributes, 2, 0, ref size));
            initialized = true;
            jobBuffer = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobBuffer, job);
            stdBuffer = Marshal.AllocHGlobal(IntPtr.Size * inherited.Length);
            Marshal.Copy(inherited, 0, stdBuffer, inherited.Length);
            Check(UpdateProcThreadAttribute(attributes, 0, JobList, jobBuffer, (nuint)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
            Check(UpdateProcThreadAttribute(attributes, 0, HandleList, stdBuffer, (nuint)(IntPtr.Size * inherited.Length), IntPtr.Zero, IntPtr.Zero));
            var startup = new StartupEx
            {
                Info = new StartupInfo { Size = (uint)Marshal.SizeOf<StartupEx>(), Flags = UseStdHandles, In = std[0], Out = std[1], Error = std[2] },
                Attributes = attributes
            };
            if (disconnected.IsCompleted) return 125;
            var line = new StringBuilder(string.Join(" ", new[] { file }.Concat(args).Select(Quote)));
            Check(CreateProcess(file, line, IntPtr.Zero, IntPtr.Zero, true, Suspended | ExtendedStartup | NoWindow,
                IntPtr.Zero, cwd, ref startup, out process));
            await pipe.WriteAsync(new byte[] { 1 });
            if (disconnected.IsCompleted) return 125;
            Check(ResumeThread(process.Thread) != uint.MaxValue);
            var exited = Task.Run(() => Check(WaitForSingleObject(process.Process, uint.MaxValue) == 0));
            if (await Task.WhenAny(exited, disconnected) != exited)
            {
                CloseHandle(job);
                job = IntPtr.Zero;
                await exited;
                return 125;
            }
            await exited;
            Check(GetExitCodeProcess(process.Process, out var code));
            return unchecked((int)code);
        }
        finally
        {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
            if (process.Process != IntPtr.Zero) CloseHandle(process.Process);
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            Marshal.FreeHGlobal(jobBuffer);
            Marshal.FreeHGlobal(stdBuffer);
        }
    }

    private static string Quote(string value)
    {
        var result = new StringBuilder().Append('"');
        int slashes = 0;
        foreach (char ch in value)
        {
            if (ch == '\\') { slashes++; continue; }
            result.Append('\\', ch == '"' ? 2 * slashes + 1 : slashes).Append(ch);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    private static void Check(bool success)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public nuint MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public nuint ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedBytes, In, Out, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupEx { public StartupInfo Info; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObject(IntPtr attributes, string? name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits info, uint bytes);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref nuint size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr property, IntPtr value, nuint size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, string cwd, ref StartupEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint processId);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr handle);
}
