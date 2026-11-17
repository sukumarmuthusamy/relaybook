const { DatabaseSync } = await import('node:sqlite');
new DatabaseSync(':memory:').close();
process.stdout.write('ok\n');
