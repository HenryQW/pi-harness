import { color, pairs } from "./tokens.mjs";

const lum = (hex) => {
	const [r, g, b] = [1, 3, 5]
		.map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
		.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
	const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
	return (x + 0.05) / (y + 0.05);
};

let failed = 0;
console.log("| Colour | On | Use | Kind | Ratio | Result |\n|---|---|---|---|---|---|");
for (const p of pairs) {
	const r = ratio(color[p.fg], color[p.bg]);
	const min = p.kind === "text" ? 4.5 : 3;
	if (r < min) failed++;
	console.log(`| ${p.fg} | ${p.bg} | ${p.use} | ${p.kind} | ${r.toFixed(2)}:1 | ${r >= min ? "pass" : "FAIL"} (min ${min}) |`);
}
if (failed) {
	console.error(`${failed} pair(s) below the minimum`);
	process.exit(1);
}
