// The scale benchmark from ../sqlite/bench.ts, run against better-sqlite3.
// Usage: node bench.ts [--rows 100000] [--passages 1000000] [--queries 200] [--out file]
import { benchMain } from '../sqlite/bench.ts';
import { driver } from './driver.ts';

benchMain(driver, 'better-sqlite3');
