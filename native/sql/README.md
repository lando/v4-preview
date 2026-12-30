# Native SQL decisions

`select` chooses a server or SQLite file from an app plan. `connection` reads
the applied service's database facts; it never guesses a port or login.
`writable` refuses a reserved database before an import, reset, or logical
seed. `client` returns the command and its credential environment separately.
Secret references remain typed bindings until execution.

`compression` reads the outer import signature, and `format` identifies binary
payloads after decompression. Detecting a PostgreSQL custom archive does not
make it loadable: the reference import uses plain SQL through `psql`, not
`pg_restore`. SQL Server uses native `.bak` through its backup/restore command.
`export_format` chooses file compression by suffix and checks stdout flags and
level ranges without touching the destination.

The stored answers in `fixtures/` were captured from reference revision
`3d5eeee8da`: `plugins/sql/src/{target,families,compression,sqlite-header,mssql}.ts`
and `sdk/src/database-creds/`. The client cases cover MySQL 8.4/9.7, MariaDB
10.3/11.4, PostgreSQL 16/18, MongoDB 8, and SQL Server 2022, with synthetic
credentials and names that exercise quoting. MariaDB probes tool names in
the actual service, and MySQL probes for the dump option added in 9.7.
The engine-free package does not register commands or change database data.
