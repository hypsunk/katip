export function getKatipUpgradeLines(): string[] {
	return [
		"KATIP özel bir yerel çataldır; kayıt defterinden veya üst projeden otomatik güncellenmez.",
		"Kod değişikliklerini aldığınız KATIP deposunda çalıştırın: npm install && npm run build && npm link",
	];
}
