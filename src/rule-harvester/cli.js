#!/usr/bin/env node
import chalk from "chalk";
import { main } from './index.js';

main().catch((err) => {
	console.error(chalk.red("\n  Fatal error:"), err.message);
	process.exit(1);
});
