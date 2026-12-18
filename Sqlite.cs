using System.Runtime.InteropServices;

sealed class Sqlite : IDisposable
{
    private IntPtr db;
    private const int Row = 100;
    private const int Done = 101;

    public Sqlite(string path)
    {
        try
        {
            Require(Native.Open(path, out db, 2 | 4, IntPtr.Zero));
            Require(Native.BusyTimeout(db, 4000));
            Exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;");
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public void Exec(string sql) => Require(Native.Exec(db, sql, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero));

    public T Write<T>(Func<T> operation)
    {
        Exec("BEGIN IMMEDIATE");
        try
        {
            var result = operation();
            Exec("COMMIT");
            return result;
        }
        catch
        {
            Exec("ROLLBACK");
            throw;
        }
    }

    public List<object?[]> Query(string sql, params object?[] arguments)
    {
        Require(Native.Prepare(db, sql, -1, out var statement, IntPtr.Zero));
        try
        {
            for (var i = 0; i < arguments.Length; i++)
            {
                var index = i + 1;
                Require(arguments[i] switch
                {
                    string value => Native.BindText(statement, index, value, -1, new IntPtr(-1)),
                    int value => Native.BindLong(statement, index, value),
                    long value => Native.BindLong(statement, index, value),
                    null => Native.BindNull(statement, index),
                    _ => throw new ArgumentException("Unsupported binding")
                });
            }

            var result = new List<object?[]>();
            int status;
            while ((status = Native.Step(statement)) == Row)
            {
                var values = new object?[Native.Columns(statement)];
                for (var i = 0; i < values.Length; i++)
                {
                    values[i] = Native.ColumnType(statement, i) switch
                    {
                        1 => Native.GetLong(statement, i),
                        3 => Marshal.PtrToStringUTF8(Native.GetText(statement, i)),
                        5 => null,
                        _ => throw new InvalidOperationException("Unexpected SQLite type")
                    };
                }
                result.Add(values);
            }
            if (status != Done)
                Require(status);
            return result;
        }
        finally
        {
            Native.Finalize(statement);
        }
    }

    private void Require(int status)
    {
        if (status != 0)
        {
            var message = db == IntPtr.Zero ? "open failed" : Marshal.PtrToStringUTF8(Native.Error(db));
            throw new InvalidOperationException($"SQLite {status}: {message}");
        }
    }

    public void Dispose()
    {
        if (db != IntPtr.Zero)
        {
            Native.Close(db);
            db = IntPtr.Zero;
        }
    }

    private static class Native
    {
        private const string Library = "winsqlite3.dll";
        private const CallingConvention C = CallingConvention.Cdecl;
        [DllImport(Library, EntryPoint = "sqlite3_open_v2", CallingConvention = C)]
        public static extern int Open([MarshalAs(UnmanagedType.LPUTF8Str)] string file, out IntPtr db, int flags, IntPtr vfs);
        [DllImport(Library, EntryPoint = "sqlite3_close_v2", CallingConvention = C)]
        public static extern int Close(IntPtr db);
        [DllImport(Library, EntryPoint = "sqlite3_busy_timeout", CallingConvention = C)]
        public static extern int BusyTimeout(IntPtr db, int milliseconds);
        [DllImport(Library, EntryPoint = "sqlite3_exec", CallingConvention = C)]
        public static extern int Exec(IntPtr db, [MarshalAs(UnmanagedType.LPUTF8Str)] string sql, IntPtr callback, IntPtr state, IntPtr error);
        [DllImport(Library, EntryPoint = "sqlite3_errmsg", CallingConvention = C)]
        public static extern IntPtr Error(IntPtr db);
        [DllImport(Library, EntryPoint = "sqlite3_prepare_v2", CallingConvention = C)]
        public static extern int Prepare(IntPtr db, [MarshalAs(UnmanagedType.LPUTF8Str)] string sql, int bytes, out IntPtr statement, IntPtr tail);
        [DllImport(Library, EntryPoint = "sqlite3_bind_text", CallingConvention = C)]
        public static extern int BindText(IntPtr statement, int index, [MarshalAs(UnmanagedType.LPUTF8Str)] string value, int bytes, IntPtr destructor);
        [DllImport(Library, EntryPoint = "sqlite3_bind_int64", CallingConvention = C)]
        public static extern int BindLong(IntPtr statement, int index, long value);
        [DllImport(Library, EntryPoint = "sqlite3_bind_null", CallingConvention = C)]
        public static extern int BindNull(IntPtr statement, int index);
        [DllImport(Library, EntryPoint = "sqlite3_step", CallingConvention = C)]
        public static extern int Step(IntPtr statement);
        [DllImport(Library, EntryPoint = "sqlite3_column_count", CallingConvention = C)]
        public static extern int Columns(IntPtr statement);
        [DllImport(Library, EntryPoint = "sqlite3_column_type", CallingConvention = C)]
        public static extern int ColumnType(IntPtr statement, int index);
        [DllImport(Library, EntryPoint = "sqlite3_column_int64", CallingConvention = C)]
        public static extern long GetLong(IntPtr statement, int index);
        [DllImport(Library, EntryPoint = "sqlite3_column_text", CallingConvention = C)]
        public static extern IntPtr GetText(IntPtr statement, int index);
        [DllImport(Library, EntryPoint = "sqlite3_finalize", CallingConvention = C)]
        public static extern int Finalize(IntPtr statement);
    }
}
