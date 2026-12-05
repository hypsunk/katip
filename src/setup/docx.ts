import { listBuiltinDocxProfiles } from "../docx/profiles.js";
import { detectDocxEngines } from "../docx/registry.js";
import {
	formatDocxExportLabel,
	getConfiguredDocxExport,
	setConfiguredDocxExport,
} from "../docx/settings.js";
import type { DocxExportFormat, DocxExportSettings } from "../docx/types.js";
import { printInfo, printSuccess, printWarning } from "../ui/terminal-core.js";
import { promptConfirm, promptSelect } from "./prompts.js";

function buildBuiltinProfileOptions(appRoot: string): Array<{ value: string; label: string; hint: string }> {
	try {
		const profiles = listBuiltinDocxProfiles(appRoot);
		const ordered = [...profiles].sort((a, b) => (a.id === "kaeu" ? -1 : b.id === "kaeu" ? 1 : a.id.localeCompare(b.id)));
		if (ordered.length > 0) {
			return ordered.map((p) => ({
				value: p.id,
				label: `${p.name} (${p.id})${p.id === "kaeu" ? " [varsayılan]" : ""}`,
				hint: `${p.institution} · varsayılan atıf: ${p.citationStyle}`,
			}));
		}
	} catch {
		// Profil dizini okunamazsa varsayılan KAEÜ seçeneğine düş.
	}
	return [{ value: "kaeu", label: "Kırşehir Ahi Evran Üniversitesi (kaeu) [varsayılan]", hint: "Varsayılan tez profili (vancouver)" }];
}

export async function configureDocxExport(
	settingsPath: string,
	appRoot: string,
): Promise<DocxExportSettings> {
	const engines = detectDocxEngines(appRoot);
	const current = getConfiguredDocxExport(settingsPath);

	printInfo(`KAEÜ Tez (Node docx): ${engines.kaeu.docxJsAvailable ? "hazır (yerleşik)" : "eksik"}`);
	printInfo(`YÖK Tez (Node docx): ${engines.yokTez.docxJsAvailable ? "hazır (yerleşik)" : "eksik"}`);
	if (engines.dergipark.ok) {
		printInfo(
			`DergiPark (Python + matplotlib): hazır (Python ${engines.dergipark.pythonVersion ?? "bilinmiyor"})`,
		);
	} else {
		printWarning(
			`DergiPark (Python + matplotlib): eksik — ${engines.dergipark.installHint ?? "pip install python-docx lxml matplotlib"}`,
		);
	}

	const selectedFormat = await promptSelect<DocxExportFormat>(
		"Varsayılan DOCX dışa aktarma biçimini seçin",
		[
			{
				value: "kaeu",
				label: "KAEÜ Tez (kaeu) [varsayılan]",
				hint: "Kırşehir Ahi Evran Üni. Tez Kılavuzu (Vancouver, yerleşik Node docx)",
			},
			{ value: "yok-tez", label: "YÖK Tez (yok-tez)", hint: "Yerleşik Node docx motoru" },
			{
				value: "dergipark",
				label: "DergiPark / TR Dizin (dergipark)",
				hint: engines.dergipark.ok ? "Python + 300 DPI PRISMA PNG" : "Python bağımlılıkları gerekli",
			},
			{ value: "both", label: "YÖK Tez + DergiPark (both)", hint: "Hem YÖK Tez hem DergiPark üretir" },
			{
				value: "all",
				label: "Tümü — KAEÜ + YÖK Tez + DergiPark (all)",
				hint: "KAEÜ Tez, YÖK Tez ve DergiPark çıktılarının tümünü üretir",
			},
			{ value: "off", label: "Kapalı (off)", hint: "Otomatik DOCX üretilmez" },
		],
		current.format,
	);

	let selectedProfile = current.profile;
	let autoOnDeliver = current.autoOnDeliver;
	if (selectedFormat === "kaeu") {
		selectedProfile = "kaeu";
	} else if (selectedFormat === "yok-tez" || selectedFormat === "both" || selectedFormat === "all") {
		const builtinOptions = buildBuiltinProfileOptions(appRoot);
		const profileOptions = builtinOptions.some((opt) => opt.value === current.profile)
			? builtinOptions
			: [
					{
						value: current.profile,
						label: `Özel profil (${current.profile})`,
						hint: "Mevcut yapılandırılmış profil",
					},
					...builtinOptions,
				];
		selectedProfile = await promptSelect<string>(
			"Varsayılan YÖK / Enstitü tez profilini seçin",
			profileOptions,
			current.profile,
		);
	}
	if (selectedFormat !== "off") {
		autoOnDeliver = await promptConfirm(
			"Literatür tesliminde (teslim) seçilen DOCX çıktıları otomatik üretilsin mi?",
			current.autoOnDeliver,
		);
	}

	const saved = setConfiguredDocxExport(settingsPath, {
		format: selectedFormat,
		autoOnDeliver,
		profile: selectedProfile,
	});
	printSuccess(
		`DOCX dışa aktarma kaydedildi: ${formatDocxExportLabel(saved.format)} · Profil: ${saved.profile} (teslimde otomatik: ${saved.autoOnDeliver ? "evet" : "hayır"})`,
	);
	return saved;
}
