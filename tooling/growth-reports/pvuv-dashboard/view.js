"use strict";

let report = JSON.parse(document.querySelector("#data").textContent);
const live = document.body.dataset.interactive === "true";
const $ = (selector) => document.querySelector(selector);
const dialog = $("dialog");
const tabs = ["总览", "页面", "功能", "来源", "访客"];
const slots = [0, 1, 7, 30];
const state = {
	tab: 0,
	range: report.ranges[0],
	search: "",
	filter: "all",
	sort: "uv",
	desc: true,
};
const paths = {
	"/": "首页",
	"/create": "创作工作台",
	"/image-to-image": "图生图编辑器",
	"/try": "体验页",
	"/docs": "使用文档",
	"/docs/quick-start": "快速入门",
	"/docs/video-beta": "视频指南",
	"/docs/credits": "积分说明",
	"/docs/image-editing": "图片编辑指南",
	"/docs/privacy": "隐私说明",
	"/docs/support": "帮助与支持",
	"/image-pass": "图片通行证",
	"/pricing": "价格方案",
	"/privacy": "隐私政策",
	"/terms": "服务条款",
	"/video-templates": "视频模板",
	"/video-templates/original-rap": "原创说唱模板",
	"/video-effects/hotel-lobby-ai": "酒店大堂特效",
	"/models": "模型目录",
	"/blog": "博客",
	"/examples": "编辑案例",
	"/contact": "联系我们",
	"/changelog": "更新日志",
	"/blog/ai-image-editing-prompts": "图片编辑提示词",
	"/blog/private-image-editing-workflow": "隐私图片编辑流程",
	"/gta-loading-screen-generator": "GTA 加载画面",
	"/gta-6-wallpaper": "GTA 6 壁纸",
	"/christmas-wallpaper": "圣诞壁纸",
	"/what-animal-do-i-look-like-ai": "动物搭档写真",
	"/fashion-show-front-row-ai": "时装秀前排视频",
	"/hungry-cat-at-5-am-ai": "清晨催饭猫视频",
	"/photo-to-coloring-page": "照片转涂色页",
	"/photo-to-figurine": "照片转手办",
	"/portrait-packs": "人像套装",
	"/ai-gif-generator": "GIF 生成器",
	"/ai-svg-generator": "SVG 生成器",
};
const sourceNames = {
	"(direct)": "直接或来源未知",
	"(unknown)": "未知来源",
	"(none)": "未标记",
	"google.com": "Google",
	"bing.com": "Bing",
	"duckduckgo.com": "DuckDuckGo",
	"chatgpt.com": "ChatGPT",
	"yahoo.com": "Yahoo",
	"yandex.com": "Yandex",
	"facebook.com": "Facebook",
	"instagram.com": "Instagram",
};
const groups = {
	organic_search: "自然搜索",
	direct: "直接或来源未知",
	referral: "网站推荐",
	ai: "AI 助手",
	organic_social: "社交平台",
	email: "邮件",
	paid_search: "付费搜索",
	paid_social: "付费社交",
	other: "其他",
	mobile: "手机",
	desktop: "电脑",
	tablet: "平板",
};
const imageActions = [
	["photo_example_selected", "选用照片案例", "picture", "gold"],
	["image_result_visible", "看到图片结果", "eye", "cyan"],
	["result_version_selected", "选择结果版本", "layers", "violet"],
];
const starterView = ["starter_plan_viewed", "展示 Starter 月付", "eye", "cyan"];
const starterClick = ["starter_plan_clicked", "点击 Starter 月付", "click", "gold"];
const starterActions = [
	starterView,
	starterClick,
	["starter_sign_in_requested", "请求登录", "user", "violet"],
	["starter_checkout_requested", "请求结账", "card", "gold"],
	["starter_checkout_redirected", "发起收银台跳转", "arrow", "mint"],
	["starter_checkout_failed", "结账请求失败", "info", "peach"],
];
const accountActions = [
	["signup", "完成注册", "user", "mint"],
	["purchase", "全站完成付款", "card", "peach"],
];
const featureActions = [...imageActions, starterClick];
const overviewActions = [...imageActions, starterView, starterClick, ...accountActions];
const propLabels = {
	watercolor: "水彩",
	portrait_lighting: "人像打光",
	product_background: "商品换背景",
	homepage: "首页",
	image_to_image: "图生图",
	print: "打印版",
	variation: "变体",
};
const starterEntries = {
	homepage_popup: "首页推荐",
	editor_offer: "编辑器推荐",
	homepage_pricing: "首页价格区",
	create_pricing: "创作页价格区",
	pricing_page: "定价页",
	plan_picker: "升级窗口",
};
const icons = {
	refresh: '<path d="M20 5v5h-5M4 19v-5h5M20 10A8.2 8.2 0 0 0 5 8M4 14a8.2 8.2 0 0 0 15 2"/>',
	users:
		'<circle cx="9" cy="8" r="3.5"/><path d="M2 20v-1c0-4 3-6 7-6s7 2 7 6v1M16 5a3.5 3.5 0 0 1 0 6m2 3c3 1 4 3 4 6"/>',
	user: '<circle cx="9" cy="8" r="3.5"/><path d="M2 20v-1c0-4 3-6 7-6s7 2 7 6v1M19 6v6m-3-3h6"/>',
	pages: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8m-8 4h8m-8 4h4"/>',
	eye: '<path d="M2 12Q12 -4 22 12Q12 28 2 12Z"/><circle cx="12" cy="12" r="3.4"/>',
	clock: '<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>',
	card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>',
	info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.5"/>',
	arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
	go: '<path d="m9 6 6 6-6 6"/>',
	close: '<path d="m6 6 12 12M6 18 18 6"/>',
	picture:
		'<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="2"/><path d="m3 17 4-4 4 4 5-6 5 6"/>',
	layers: '<path d="m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5"/>',
	grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
	route:
		'<circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M9 6h8a3 3 0 0 1 0 6H7a3 3 0 0 0 0 6h8"/>',
	click: '<path d="m9 9 12 5-5 2-2 5zM4 4l2 2m4-4v3M2 10h3m1 4-2 2M14 6l2-2"/>',
	search: '<circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>',
	calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',
};
const icon = (name) =>
	`<svg viewBox="0 0 24 24" class="icon" aria-hidden="true">${icons[name]}</svg>`;
const esc = (str) =>
	String(str)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
const fmt = (n) => (n == null ? "—" : n.toLocaleString("zh-CN"));
const pct = (n) => (n == null ? "—" : (n * 100).toFixed(1) + "%");
const rate = (n, d) => (d && n != null ? n / d : null);
const duration = (ms) => {
	if (ms == null) return "—";
	const s = Math.round(ms / 1000);
	return (s >= 60 ? Math.floor(s / 60) + " 分 " : "") + (s % 60) + " 秒";
};
const sourceName = (key) => (Object.hasOwn(sourceNames, key) ? sourceNames[key] : key);
const pageName = (path) =>
	paths[path] ??
	path
		.split("/")
		.pop()
		.replaceAll("-", " ")
		.replace(/\b[a-z]/g, (initial) => initial.toUpperCase());
const catalog = new Intl.DisplayNames("zh-CN", { type: "region" });
const sortedByUv = (list) => [...list].sort((a, b) => b.uv - a.uv || b.pv - a.pv);
const empty = (msg = "所选时段没有记录") => `<p class="empty">${msg}</p>`;
const mark = (name, color) => `<span class="mark ${color}">${icon(name)}</span>`;
const all = (tab, label = "查看全部") =>
	`<button class="link" data-tab="${tab}">${label}${icon("arrow")}</button>`;
const title = (name, more = "") => `<div class="section-title"><h2>${name}</h2>${more}</div>`;
const button = (type, key, body) =>
	`<button class="row-button" data-${type}="${esc(key)}">${body}${icon("go")}</button>`;
const rowLabel = (name, small = "") =>
	`<span class="row-label"><b>${esc(name)}</b>${small ? `<small>${esc(small)}</small>` : ""}</span>`;
const clock = new Intl.DateTimeFormat("zh-CN", {
	timeZone: "Asia/Shanghai",
	dateStyle: "short",
	timeStyle: "medium",
	hour12: false,
});

function header() {
	const iris = Array.from(
		{ length: 6 },
		(_, i) =>
			`<path transform="rotate(${i * 60} 20 20)" d="M11 4.4a18 18 0 0 1 17.7-.2L22.4 15H5z"/>`,
	).join("");
	$("#header").innerHTML =
		`<div class="brand"><svg viewBox="0 0 40 40" aria-hidden="true">${iris}</svg>EzImageAI</div>
	<div class="meta"><span>PVUV 快照 · 北京时间 ${clock.format(new Date(report.captured))}</span><button data-help aria-label="统计说明">${icon("info")}<b>统计说明</b></button><button id="refresh">${icon("refresh")}${live ? "刷新数据" : "如何刷新"}</button></div>`;
	$("#refresh").onclick = live
		? refreshDashboard
		: () =>
				show(
					"如何刷新数据",
					"当前打开的是离线 HTML 快照。",
					`<div class="guide"><h3>双击同目录里的 open-dashboard.cmd</h3><p>浏览器会打开可刷新的面板。点右上角的“刷新数据”即可从 PVUV 获取最新统计，并保存到这份 HTML 中。</p><h3>已经更新过文件？</h3><button class="link" id="reload">重新载入本地快照${icon("refresh")}</button></div>`,
				);
	$("footer").innerHTML =
		`<span>PVUV · 按 UTC 自然日统计，已过滤机器人。</span><span>${live ? "刷新成功后自动保存离线快照。" : "双击同目录的 <b>open-dashboard.cmd</b> 打开可刷新的面板"}</span>`;
}

let busy = false;
function notice(text, error = false) {
	$("#notice").textContent = text;
	$("#notice").classList.toggle("warning", error);
}
async function refreshDashboard() {
	if (busy) return;
	busy = true;
	$("#refresh").disabled = true;
	$("#refresh").innerHTML = icon("refresh") + "刷新中";
	notice("正在连接 PVUV，刷新期间可继续查看数据。");
	try {
		const response = await fetch("refresh", {
			method: "POST",
			headers: { "X-EzImageAI-Dashboard": "refresh" },
			credentials: "omit",
			mode: "same-origin",
		});
		if (!response.ok) {
			notice("刷新失败，已保留原快照。请检查网络和 PVUV 读取权限后重试。", true);
			return;
		}
		const next = await response.json();
		const selected = next.ranges.find((r) => r.days === state.range.days);
		if (!selected) throw new Error("Missing period");
		report = next;
		state.range = selected;
		const editing = $(".filters input:focus");
		const caret = editing?.selectionStart;
		if (dialog.open) dialog.close();
		paint();
		if (editing) {
			$(".filters input").focus({ preventScroll: true });
			$(".filters input").setSelectionRange(caret, caret);
		}
		notice(
			next.ranges.some((r) => r.funnelsUnavailable || r.pending?.length)
				? "已更新访问和点击数据，部分明细暂时无法读取。"
				: "已更新 4 个时段，离线快照已保存。",
		);
	} catch {
		notice("未能完成刷新，仍显示原快照。请重新打开 open-dashboard.cmd 后重试。", true);
	} finally {
		busy = false;
		header();
	}
}

if (live) {
	const status = new EventSource("status");
	status.onmessage = (event) => {
		if (busy && /^[1-4]$/.test(event.data))
			notice(`正在读取 PVUV 数据（${event.data}/4），可继续查看当前快照。`);
	};
	status.onerror = () => {
		if (status.readyState === EventSource.CLOSED)
			notice("本地连接已断开。请重新打开 open-dashboard.cmd。", true);
	};
}

function navigation() {
	const r = state.range;
	const labelsByReport = {
		page: "页面",
		source: "来源",
		entry_page: "入口页",
		exit_page: "退出页",
		device: "设备",
		country: "国家或地区",
		channel: "渠道",
	};
	const pending = (r.pending ?? []).map((key) => labelsByReport[key]).join("、");
	const historical = new Date().toISOString().slice(0, 10) !== report.captured.slice(0, 10);
	const labels = [
		historical ? "快照当天" : "今天",
		historical ? "前一天" : "昨天",
		"近 7 天",
		"近 30 天",
	];
	$("#controls").innerHTML = `<div><h1>访问与功能分析</h1>
	<p>${icon("calendar")}${r.start}${r.start !== r.end ? " 至 " + r.end : ""} UTC${!r.days ? " · 当天未结束" : r.truncated ? " · 从 PVUV 建站日算起" : r.days > 1 ? " · 不含" + labels[0] : ""}</p>
	${r.funnelsUnavailable ? '<p class="gold">部分转化漏斗暂时无法读取，点击次数和人数已独立统计。</p>' : ""}
	${pending ? `<p class="gold">${esc(pending)}明细仍在生成，请稍后刷新。</p>` : ""}</div>
	<div class="periods" role="group" aria-label="统计周期">${slots.map((d, i) => `<button data-days="${d}" aria-pressed="${r.days === d}">${labels[i]}</button>`).join("")}</div>`;
	$("#tabs").innerHTML = tabs
		.map(
			(t, i) =>
				`<button data-tab="${i}" aria-pressed="${state.tab === i}">${icon(["grid", "pages", "click", "route", "users"][i])}${t}</button>`,
		)
		.join("");
}

function summary(r) {
	const { uv, pv, sessions, bounce, duration: ms, previous } = r.overview;
	const { start, finish } = r.registrations ?? {};
	const metric = (name, value, note, key, color, delta) => `<div class="metric">
		<div>${mark(key, color)}${name}</div>
		<strong>${value}</strong>${delta != null ? `<span class="delta ${delta < 0 ? "peach" : "mint"}">${delta >= 0 ? "+" : ""}${pct(delta)}</span>` : ""}
		<p>${note}</p></div>`;
	return `<section class="metrics">
		${metric("访客数 UV", fmt(uv), fmt(sessions) + " 次访问", "users", "gold", previous?.uv ? uv / previous.uv - 1 : null)}
		${metric("浏览量 PV", fmt(pv), uv ? "人均浏览 " + (pv / uv).toFixed(2) + " 页" : "人均浏览 —", "eye", "cyan", previous?.pv ? pv / previous.pv - 1 : null)}
		${metric("访问后注册率", pct(rate(finish, start)), r.registrations ? `漏斗 ${fmt(start)} 人中 ${fmt(finish)} 人注册` : "漏斗暂不可用", "user", "mint")}
		${metric("平均访问时长", duration(ms), "跳出率 " + pct(bounce), "clock", "violet")}
	</section>`;
}

function trend() {
	return `<section class="trend">${title("访问趋势", `<div class="legends"><span class="gold">访客 UV</span><span class="cyan">浏览 PV</span></div>`)}
	<div id="chart"></div><div id="point" aria-live="polite"></div></section>`;
}

function draw() {
	const el = $("#chart");
	if (!el) return;
	const points = state.range.series;
	const w = Math.floor(el.clientWidth),
		h = el.clientHeight,
		left = 33,
		right = w - 19,
		bottom = h - 30;
	const max = Math.max(1, ...points.map((p) => Math.max(p.pv, p.uv)));
	const step = Math.pow(10, Math.floor(Math.log10(max / 4)));
	const unit = Math.max(1, Math.ceil(max / 4 / step) * step);
	const x = (i) =>
		points.length === 1 ? (left + right) / 2 : left + ((right - left) * i) / (points.length - 1);
	const y = (v) => bottom - ((bottom - 12) * v) / (4 * unit);
	const line = (k) => points.map((p, i) => (i ? "L" : "M") + x(i) + "," + y(p[k])).join(" ");
	const skip = Math.ceil((points.length - 1) / Math.max(1, Math.floor((right - left) / 50)));
	const series = (k, c) => `<defs><linearGradient id="${k}" x2="0" y2="1">
	<stop stop-color="var(--${c})" stop-opacity=".21"/><stop offset="1" stop-color="var(--${c})" stop-opacity="0"/></linearGradient></defs>
	<path d="${line(k)}L${x(points.length - 1)},${bottom}H${x(0)}Z" fill="url(#${k})"/>
	<path d="${line(k)}" stroke="var(--${c})" fill="none" stroke-width="2.3" stroke-linejoin="round"/>
	${points.map((p, i) => `<circle cx="${x(i)}" cy="${y(p[k])}" r="${points.length > 15 ? 2.2 : 3.6}" fill="var(--sheet)" stroke="var(--${c})" stroke-width="2"/>`).join("")}`;
	el.innerHTML =
		`<svg aria-hidden="true" viewBox="0 0 ${w} ${h}">
		${[0, 1, 2, 3, 4].map((i) => `<path d="M${left} ${y(i * unit)}H${right}" class="gridline"/><text x="${left - 8}" y="${y(i * unit) + 4}" text-anchor="end">${fmt(i * unit)}</text>`).join("")}
		${series("pv", "cyan")}${series("uv", "gold")}
		${points.map((p, i) => (i === points.length - 1 || (i % skip === 0 && points.length - 1 - i >= skip) ? `<text x="${x(i)}" y="${bottom + 22}" text-anchor="middle">${p.label}</text>` : "")).join("")}
		<path id="cursor" class="cursor" d="M0 8V${bottom}"/></svg>` +
		points
			.map(
				(p, i) =>
					`<button class="point" data-i="${i}" aria-label="${p.label} 访客 ${p.uv} 浏览 ${p.pv}" style="left:${i ? (x(i) + x(i - 1)) / 2 : 0}px;right:${i === points.length - 1 ? 0 : w - (x(i) + x(i + 1)) / 2}px"></button>`,
			)
			.join("");
	const select = (i) => {
		const p = points[i];
		$("#cursor").setAttribute("transform", "translate(" + x(i) + ")");
		$("#point").innerHTML =
			`<span>${p.label}${p.partial ? " · 未结束" : ""}</span><span>访客 <b class="gold">${fmt(p.uv)}</b></span><span>浏览 <b class="cyan">${fmt(p.pv)}</b></span>`;
	};
	for (const b of el.querySelectorAll(".point"))
		b.onpointerenter = b.onfocus = b.onclick = () => select(Number(b.dataset.i));
	select(points.length - 1);
}

function actionsTable(r, actions) {
	return `<div class="action-list"><div class="action-row small"><span>操作</span><span>人数</span><span>次数</span></div>
	${actions
		.map(([key, name, symbol, color]) => {
			const v = r.events[key];
			return `<div class="action-row"><span>${mark(symbol, color)}${name}</span><b>${fmt(v?.visitors)}</b><b>${fmt(v?.count)}</b></div>`;
		})
		.join("")}</div>`;
}

function ranking(r, kind) {
	const page = kind === "page";
	if (r.pending?.includes(kind))
		return `<section>${title(page ? "热门页面" : "主要来源")}${empty("明细仍在生成")}</section>`;
	const list = sortedByUv(page ? r.pages : r.source).slice(0, 5);
	return `<section>${title(page ? "热门页面" : "主要来源", all(page ? 1 : 3))}
	<div class="rank small"><span>${page ? "页面" : "来源"}</span><span>访客</span><span>浏览</span></div>
	${
		list
			.map(
				(
					item,
				) => `<div class="rank"><div class="bar-cell ${page ? "gold" : "cyan"}" style="--w:${100 * (rate(item.uv, list[0].uv) ?? 0)}%">
	${button(kind, item.path ?? item.key, esc(page ? pageName(item.path) : sourceName(item.key)))}</div><b>${fmt(item.uv)}</b><span>${fmt(item.pv)}</span></div>`,
			)
			.join("") || empty()
	}</section>`;
}

function overview(r) {
	return (
		summary(r) +
		`<div class="grid main-grid">${trend()}<section>${title("功能使用", all(2, "查看明细"))}${actionsTable(r, overviewActions)}
	<p class="tip">按操作去重。${r.events.purchase ? "付款以账单为准。" : "未收到付款事件，实际收款请查账单。"}</p></section></div>
	<div class="grid">${ranking(r, "page")}${ranking(r, "source")}</div>`
	);
}

function gridTable(headings, rows, sortable = false) {
	if (!rows.length) return empty();
	return `${sortable ? '<p class="swipe">左右滑动表格查看更多指标</p>' : ""}<div class="scroll"><table><thead><tr>${headings
		.map(([key, label]) => {
			const active = sortable && key === state.sort;
			return `<th scope="col" ${active ? `aria-sort="${state.desc ? "descending" : "ascending"}"` : ""}>${sortable && key ? `<button data-sort="${key}">${label}<span>${active ? (state.desc ? "↓" : "↑") : "↕"}</span></button>` : label}</th>`;
		})
		.join(
			"",
		)}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function sortRows(rows) {
	return rows.sort((a, b) => {
		const x = a[state.sort],
			y = b[state.sort];
		if (x == null || y == null) return Number(x == null) - Number(y == null);
		const cmp = typeof x === "string" ? x.localeCompare(y, "zh-CN") : x - y;
		return (state.desc ? -1 : 1) * cmp;
	});
}

function pageGroup(path) {
	if (/^\/(blog|docs)(\/|$)/.test(path)) return "文章与文档";
	if (
		/^\/video/.test(path) ||
		path === "/fashion-show-front-row-ai" ||
		path === "/hungry-cat-at-5-am-ai"
	)
		return "视频";
	if (/^\/(models|gpt-|nano-|minimax-|seedream-|magi-)/.test(path)) return "模型";
	if (/^\/(pricing|image-pass|terms|privacy|changelog|contact)$/.test(path)) return "价格与站务";
	return "创作与工具";
}

function pages(r) {
	if (r.pending?.includes("page")) return empty("页面明细仍在生成，请稍后刷新。");
	const unseen = report.catalog.filter((p) => !r.pages.some((row) => row.path === p));
	return `<section class="large">${title("页面访问", `<span class="small" id="shown"></span>`)}
	<div class="filters"><label>${icon("search")}<input type="search" placeholder="搜页面名称或路径" aria-label="搜页面名称或路径" value="${esc(state.search)}"></label>
	<select aria-label="页面分类"><option value="all">全部访问页</option>${["创作与工具", "模型", "视频", "文章与文档", "价格与站务"].map((k) => `<option ${state.filter === k ? "selected" : ""}>${k}</option>`).join("")}
	<option value="missing" ${state.filter === "missing" ? "selected" : ""}>未记录访问（${unseen.length}）</option></select></div>
	<p class="tip" id="page-hint"></p><div id="pages"></div></section>`;
}

function updatePages() {
	const r = state.range,
		missing = state.filter === "missing";
	const list = missing
		? report.catalog.filter((p) => !r.pages.some((row) => row.path === p)).map((path) => ({ path }))
		: r.pages;
	const entries = list
		.map((p) => ({
			...p,
			name: pageName(p.path),
			average: rate(p.time, p.pv),
			signups: p.journey?.finish,
		}))
		.filter(
			(p) =>
				(missing || state.filter === "all" || pageGroup(p.path) === state.filter) &&
				(p.name + " " + p.path).toLowerCase().includes(state.search.trim().toLowerCase()),
		);
	$("#shown").textContent = entries.length + " 个页面";
	$("#page-hint").textContent = missing
		? "这些页面在当前站点地图中，但本期没有匹配的 PVUV 浏览记录。页面上线时间、访客的统计许可和采集范围都会影响结果。"
		: "点页面名称查看来源和后续操作。入口、退出按会话计，停留为每次浏览的平均时长。";
	$("#pages").innerHTML =
		entries.length === 0
			? empty("找不到匹配的页面，试试其他分类或关键词。")
			: missing
				? `<div class="unseen">${entries.map((p) => rowLabel(p.name, p.path)).join("")}</div>`
				: gridTable(
						[
							["name", "页面"],
							["uv", "访客"],
							["pv", "浏览"],
							["entries", "入口"],
							["exits", "退出"],
							["average", "停留"],
							["signups", "随后注册"],
						],
						sortRows(entries).map((p) => [
							button("page", p.path, rowLabel(p.name, p.path)),
							fmt(p.uv),
							fmt(p.pv),
							fmt(p.entries),
							fmt(p.exits),
							duration(p.average),
							fmt(p.signups),
						]),
						true,
					);
}

function flow(label, stats, unseen = false) {
	if (!stats)
		return `<div class="flow"><div><b>${label}</b><span class="small">暂不可用</span></div></div>`;
	const fraction = unseen ? null : rate(stats.finish, stats.start);
	return `<div class="flow"><div><b>${label}</b><strong>${pct(fraction)}</strong></div>
	<div class="meter"><i style="width:${(fraction ?? 0) * 100}%"></i></div>
	<div class="small">${unseen ? "本期未收到付款事件" : fmt(stats.start) + " 人中，" + fmt(stats.finish) + " 人完成下一步"}${stats.start > 0 && stats.start < 20 ? " · 样本少" : ""}</div></div>`;
}

const totals = (p) => (p ? rowLabel(fmt(p.visitors) + " 人", fmt(p.count) + " 次") : "—");

function portraitDetails(r) {
	const columns = [
		["", "动物写真"],
		["", "秀场前排"],
		["", "催饭猫"],
	];
	const seen = r.events.portrait_showcase_viewed;
	const views = (path) => {
		const page = r.pages.find((row) => row.path === path);
		return page ? totals({ visitors: page.uv, count: page.pv }) : "—";
	};
	const action = (key, label) => [
		label,
		key === "confirm_clicked" ? "不适用" : totals(r.events["animal_twin_" + key]),
		totals(r.events["front_row_" + key]),
		key === "preview_selected" ? "不适用" : totals(r.events["hungry_cat_" + key]),
	];
	const actions = [
		action("preview_selected", "切换到弹窗预览"),
		action("clicked", "点击站内入口"),
		[
			"访问内页",
			views("/what-animal-do-i-look-like-ai"),
			views("/fashion-show-front-row-ai"),
			views("/hungry-cat-at-5-am-ai"),
		],
		action("upload_clicked", "打开选图器"),
		action("photo_selected", "选好照片"),
		action("sign_in_clicked", "点击登录继续"),
		action("generate_clicked", "点击生成"),
		action("confirm_clicked", "确认视频积分"),
	];
	const entries = Object.entries({
		homepage_popup: "首页弹窗",
		quick_start: "快捷卡片",
		image_tools: "图片工具区",
		video_templates: "视频推荐区",
		desktop_menu: "桌面菜单",
		mobile_menu: "手机菜单",
		sidebar: "侧栏",
		footer: "页脚",
		related_tool: "其他工具内页",
	}).flatMap(([key, label]) => {
		const animal = r.props?.animal_twin_entry?.find((p) => p.key === key);
		const video = r.props?.front_row_entry?.find((p) => p.key === key);
		const cat = r.props?.hungry_cat_entry?.find((p) => p.key === key);
		return animal || video || cat ? [[label, totals(animal), totals(video), totals(cat)]] : [];
	});
	return `<div class="grid">
	<section>${title("照片模板点击")}${gridTable([["", "操作"], ...columns], actions)}
	<p class="tip">${seen ? "弹窗推荐栏可见满 1 秒，记录 " + fmt(seen.visitors) + " 人、" + fmt(seen.count) + " 次。" : "本期暂无弹窗推荐栏的展示记录。"}内页访问包括搜索和直接访问。每行独立去重。点击生成或确认积分不代表任务成功。</p></section>
	<section>${title("从哪里点进工具")}${entries.length ? gridTable([["", "入口"], ...columns], entries) : empty("本期暂无入口点击明细")}
	<p class="tip">仅统计首页弹窗、推荐卡片、菜单、页脚和工具互链等站内入口。同一人可能使用多个入口，人数不能相加。破折号表示缺少记录。</p></section></div>`;
}

function catDetails(r) {
	const prop = (dim, key) => totals(r.props?.[dim]?.find((p) => p.key === key));
	const references = Object.entries({
		ig_siamese: "IG 暹罗猫",
		ig_calico: "IG 三花猫",
		ig_ginger: "IG 橘猫",
		tk_black: "TikTok 黑猫",
		tk_skit: "TikTok 真人演猫",
		tk_original: "TikTok 猫狗原梗",
	}).map(([key, label]) => [
		label,
		prop("cat_display", key),
		prop("cat_select", key),
		key.startsWith("tk_") ? prop("cat_play", key) : "不可测",
		prop("cat_error", key),
		prop("cat_open", key),
	]);
	const steps = [
		["手动选择 768P", prop("cat_quality", "768p")],
		["手动选择 2K", prop("cat_quality", "2k")],
		["切换到分镜", totals(r.events.hungry_cat_storyboard_selected)],
		["展开台词和时间", totals(r.events.hungry_cat_script_opened)],
		["点击对白字幕", totals(r.events.hungry_cat_captions_clicked)],
		["点击时间轨", totals(r.events.hungry_cat_clock_clicked)],
	];
	return `<div class="grid"><section>${title("催饭猫参考原片")}${gridTable(
		["原片", "展示", "选择", "播放", "加载失败", "原帖点击"].map((name) => ["", name]),
		references,
	)}
	<p class="tip">播放器就绪且至少一半连续可见 1 秒才计展示。播放只认 TikTok 返回的播放状态。原帖点击仅统计站内的原帖链接。</p></section>
	<section>${title("催饭猫画质和脚本")}${gridTable(
		[
			["", "操作"],
			["", "人数和次数"],
		],
		steps,
	)}
	<p class="tip">默认画质和恢复草稿不计选择。缺少记录时显示破折号。</p></section></div>`;
}

function starterDetails(r) {
	const entries = Object.entries(starterEntries).flatMap(([key, label]) => {
		const viewed = r.props?.starter_view_entry?.find((p) => p.key === key);
		const clicked = r.props?.starter_entry?.find((p) => p.key === key);
		if (!viewed && !clicked) return [];
		return [[label, totals(viewed), totals(clicked)]];
	});
	return `<div class="grid">
	<section>${title("Starter 月付展示与结账")}${actionsTable(r, starterActions)}
	<p class="tip">每行单独去重，无法据此判断同一人完成了哪些步骤。跳转只表示已发起前往收银台的操作，实际付款请查账单。</p></section>
	<section>${title("Starter 月付入口")}${gridTable(
		[
			["", "入口"],
			["", "展示"],
			["", "点击"],
		],
		entries,
	)}<p class="tip">套餐出现在屏幕上计为展示，主动选择套餐计为点击。访客可能使用多个入口，各入口人数不能相加。破折号表示缺少记录。</p></section></div>`;
}

function features(r) {
	const props = Object.entries({
		example: "选用的案例",
		entry: "案例入口",
		version: "选用的版本",
	}).flatMap(([k, label]) =>
		(r.props?.[k] ?? []).map((p) => [label, propLabels[p.key], fmt(p.visitors), fmt(p.count)]),
	);
	return `${portraitDetails(r)}${catDetails(r)}${starterDetails(r)}<div class="grid"><div class="stack">
	<section>${title("功能使用明细")}${actionsTable(r, [...imageActions, ...accountActions])}
	<p class="tip">同一个人可操作多次。看到结果代表预览已显示，不能据此统计生成任务总量。</p></section>
	<section>${title("案例和版本偏好")}${gridTable(
		[
			["", "维度"],
			["", "选项"],
			["", "人数"],
			["", "次数"],
		],
		props,
	)}<p class="tip">同一次点击可同时按案例和入口统计，不能相加。</p></section></div>
	<section>${title("同一访客的后续操作")}
	<p class="tip">每行独立计算，两步都要在所选时段内依次发生。</p>
	${flow("首页 → 创作工作台", r.workspace)}
	${flow("访问页面 → 注册", r.registrations)}
	${flow("选用案例 → 看到图片结果", r.exampleResult)}
	${flow("看到图片结果 → 选择版本", r.versions)}
	${flow("注册 → 全站付款", r.payment, !r.events.purchase)}
	<p class="tip">付款统计包含全站商品。跨出统计时段的后续操作不计入本次漏斗。</p></section></div>
	<section>${title("还有哪些操作看不到？")}<p class="note">首页和创作工作台共用图片与视频入口。仅靠页面访问无法区分两种模式。选图和生成点击仅单列上面两个人像工具，具体模型、失败原因和下载人数未在此统计。</p></section>`;
}

function channelList(list, kind) {
	const items = sortedByUv(list).filter((x) => x.uv || x.pv);
	if (!items.length) return empty();
	return (
		`<div class="rank small"><span>${kind === "country" ? "国家或地区" : kind === "device" ? "设备" : "渠道"}</span><span>访客</span><span>浏览</span></div>` +
		items
			.map(
				(p) =>
					`<div class="rank"><div class="bar-cell cyan" style="--w:${100 * (rate(p.uv, items[0].uv) ?? 0)}%"><span>${esc(kind === "country" ? catalog.of(p.key) : Object.hasOwn(groups, p.key) ? groups[p.key] : p.key)}</span></div><b>${fmt(p.uv)}</b><span>${fmt(p.pv)}</span></div>`,
			)
			.join("")
	);
}

function getSource(r, key) {
	const find = (flow) => flow?.sources.find((s) => s.key === key);
	const row = find(r.registrations);
	const entry = r.source.find((s) => s.key === key);
	return {
		...entry,
		key,
		name: sourceName(key),
		start: row?.start,
		signups: row?.finish,
		rate: row?.start >= 20 ? rate(row.finish, row.start) : null,
		examples: find(r.examples)?.finish,
		results: find(r.results)?.finish,
	};
}

function sources(r) {
	const names = [
		...new Set(
			[
				...r.source,
				...(r.registrations?.sources ?? []),
				...(r.examples?.sources ?? []),
				...(r.results?.sources ?? []),
			].map((p) => p.key),
		),
	];
	const list = sortRows(names.map((k) => getSource(r, k)));
	const columns = [
		["name", "来源"],
		["uv", "访客"],
		["pv", "浏览"],
		["start", "漏斗人数"],
		["signups", "随后注册"],
		["rate", "注册率"],
		["examples", "选用案例"],
		["results", "看到结果"],
	];
	return `<section class="large">${title("流量来源", r.pending?.includes("source") ? "明细仍在生成" : `<span class="small">${list.length} 个来源</span>`)}
	<p class="tip">点来源看访问过的页面。注册、选用案例、看到结果分别统计访问之后的行为。注册率以该来源注册漏斗的起点人数为分母。少于 20 人时仅列出人数。</p>
	${gridTable(
		columns,
		list.map((p) => [
			button("source", p.key, rowLabel(p.name, p.name === p.key ? "" : p.key)),
			fmt(p.uv),
			fmt(p.pv),
			fmt(p.start),
			fmt(p.signups),
			p.start < 20 ? "样本少" : pct(p.rate),
			fmt(p.examples),
			fmt(p.results),
		]),
		true,
	)}</section>
	<section>${title("获客渠道")}${r.pending?.includes("channel") ? empty("明细仍在生成") : channelList(r.channel, "channel")}</section>`;
}

function audience(r) {
	const o = r.overview;
	return `<div class="grid visitor"><div class="stack"><section>${title("设备分布")}${r.pending?.includes("device") ? empty("明细仍在生成") : channelList(r.device, "device")}</section>
	<section>${title("访问深度")}<div class="pairs">${pairs([
		["访问次数", fmt(o.sessions)],
		["每次访问浏览", o.sessions ? (o.pv / o.sessions).toFixed(2) + " 页" : "—"],
		["平均访问时长", duration(o.duration)],
		["跳出率", pct(o.bounce)],
	])}</div><p class="tip">一个人可能多次访问或使用多台设备。设备和国家的访客数不能相加作为全站总数。</p></section></div>
	<section>${title("访客来自哪里")}${r.pending?.includes("country") ? empty("明细仍在生成") : channelList(r.country, "country")}</section></div>`;
}

function pairs(values) {
	return values.map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("");
}

function show(titleText, description, body) {
	dialog.innerHTML = `<div class="section-title"><h2 id="detail-title">${esc(titleText)}</h2><button class="close" aria-label="关闭" data-close>${icon("close")}</button></div>
	<p class="subtitle">${esc(description)}</p>${body}`;
	if (!dialog.open) dialog.showModal();
	else dialog.querySelector(".close").focus();
	dialog.scrollTop = 0;
}

function showPage(path) {
	const r = state.range;
	const p = r.pages.find((row) => row.path === path);
	const j = p.journey;
	const activity = j
		? `<h3>访问后的操作 · 漏斗起点 ${fmt(j.start)} 人</h3>
	<div class="pairs">${pairs([["随后注册", fmt(j.finish)], ...featureActions.map(([k, label]) => [label, fmt(j.actions?.[k])])])}</div>
	<p class="tip">后续操作可发生在其他页面，各项独立计算。同一访客也可能出现在多个页面中。</p>
	<h3>这批访客从哪里来</h3>
	${gridTable(
		[
			["", "来源"],
			["", "漏斗人数"],
			["", "随后注册"],
		],
		j.sources.map((s) => [
			button("source", s.key, esc(sourceName(s.key))),
			fmt(s.start),
			fmt(s.finish),
		]),
	)}`
		: empty(
				r.funnelsUnavailable
					? "此页来源和后续操作暂不可用。"
					: "只对访客数前 50 的页面查询来源和后续操作。",
			);
	show(
		pageName(path),
		path,
		`<div class="pairs">${pairs([
			["访客 UV", fmt(p.uv)],
			["浏览 PV", fmt(p.pv)],
			["入口会话", fmt(p.entries)],
			["退出会话", fmt(p.exits)],
			["访问次数", fmt(p.sessions)],
			["平均停留", duration(rate(p.time, p.pv))],
		])}</div>${activity}`,
	);
}

function showSource(key) {
	const r = state.range;
	const s = getSource(r, key);
	const rows = r.pages
		.flatMap((p) => {
			const v = p.journey?.sources.find((t) => t.key === key);
			return v ? [{ ...v, path: p.path }] : [];
		})
		.sort((x, y) => y.start - x.start);
	show(
		s.name,
		"来源明细 · " + key,
		`<div class="pairs">${pairs([
			["访客 UV", fmt(s.uv)],
			["浏览 PV", fmt(s.pv)],
			["注册漏斗人数", fmt(s.start)],
			["随后注册", fmt(s.signups)],
			["选用案例", fmt(s.examples)],
			["看到结果", fmt(s.results)],
		])}</div><h3>访问过哪些页面</h3>
	<p class="tip">${r.funnelsUnavailable ? "部分页面漏斗暂不可用，明细可能不完整。" : "按各页的独立漏斗统计，同一人可能出现在多行。展示访客数前 50 页中能匹配到此来源的记录。"}</p>
	${
		!rows.length && r.funnelsUnavailable
			? ""
			: gridTable(
					[
						["", "页面"],
						["", "漏斗人数"],
						["", "随后注册"],
					],
					rows.map((p) => [
						button("page", p.path, rowLabel(pageName(p.path), p.path)),
						fmt(p.start),
						fmt(p.finish),
					]),
				)
	}`,
	);
}

function help() {
	show(
		"统计说明",
		"EzImageAI · PVUV 本地快照",
		`<div class="guide">
	<h3>怎样更新？</h3><p>双击报表旁的 open-dashboard.cmd，点右上角的“刷新数据”。刷新需要联网，成功后会更新本地 HTML。今天和昨天均按 UTC 划分，北京时间每天 08:00 开始新的一天。</p>
	<h3>哪些访问会计入？</h3><p>访问概览、页面和来源只用 PVUV 标为正常的流量。访客 UV 在选定时段内去重，浏览 PV 可重复，访问次数按会话计。不同天、页面和来源的访客可能重叠。跳出率使用 PVUV 的默认口径。</p>
	<h3>为什么看到的注册人数不同？</h3><p>功能明细统计 PVUV 收到的事件，排除机器人。访问后注册只统计先访问、后注册且两步均在本期的访客。漏斗按有正常活动的访客计算，页面流量按正常访问记录计算，两者人数可能有差异。各项比例只取同一个漏斗的分子和分母。</p>
	<h3>怎样看缺失数据？</h3><p>0 表示查询结果为零。破折号表示没有对应记录、样本不足或无法计算。统计受访客许可、采集范围和上报延迟影响，不能用来核对订单或任务总数。</p>
	<h3>时间与变化</h3><p>PVUV 站点创建于 ${esc(report.created)}。近 7 天、近 30 天截至昨天。仅当上期也有完整的日期范围时显示变化百分比，比较相邻的等长时段。图表按日或小时显示，最后一个未结束的小时仍可能变化。</p></div>`,
	);
}

function paint() {
	navigation();
	const render = [overview, pages, features, sources, audience][state.tab];
	$("#content").innerHTML = render(state.range);
	if (state.tab === 1 && !state.range.pending?.includes("page")) {
		updatePages();
		$(".filters input").oninput = (e) => {
			state.search = e.target.value;
			updatePages();
		};
		$(".filters select").onchange = (e) => {
			state.filter = e.target.value;
			updatePages();
		};
	}
	if (state.tab === 0) draw();
}

document.addEventListener("click", (event) => {
	const b = event.target.closest("button");
	if (!b) return;
	if (b.id === "reload") location.reload();
	const { tab, days, page, source, sort, help: info, close } = b.dataset;
	if (close !== undefined) dialog.close();
	if (info !== undefined) help();
	if (page) showPage(page);
	if (source) showSource(source);
	if (days !== undefined || tab !== undefined) {
		const moved = tab !== undefined && !b.closest("nav");
		if (days !== undefined) state.range = report.ranges.find((r) => r.days === Number(days));
		if (tab !== undefined)
			Object.assign(state, { tab: Number(tab), filter: "all", search: "", sort: "uv", desc: true });
		paint();
		$(days !== undefined ? "[data-days][aria-pressed=true]" : "nav [aria-pressed=true]").focus({
			preventScroll: true,
		});
		if (moved) $("#tabs").scrollIntoView({ block: "start" });
	}
	if (sort) {
		state.desc = state.sort === sort ? !state.desc : sort !== "name";
		state.sort = sort;
		if (state.tab === 1) updatePages();
		else $("#content").innerHTML = sources(state.range);
		$(`[data-sort="${sort}"]`).focus({ preventScroll: true });
	}
});
window.addEventListener("resize", draw);
header();
paint();
