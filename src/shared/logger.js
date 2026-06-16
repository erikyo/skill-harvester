import chalk from "chalk";

export function log(msg) {
	console.log(chalk.cyan("  →"), msg);
}

export function warn(msg) {
	console.log(chalk.yellow("  ⚠"), msg);
}

export function success(msg) {
	console.log(chalk.green("  ✔"), msg);
}

export function section(msg) {
	console.log("\n" + chalk.bold.white(msg));
}

export function indent(msg) {
	console.log(chalk.gray("    ") + msg);
}
