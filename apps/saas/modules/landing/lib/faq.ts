export const HOME_FAQ_KEYS = [
	"restrictions",
	"guestAvailability",
	"guestVsFree",
	"editTiers",
	"creditReservation",
	"failedEdits",
	"privateUploads",
	"formats",
	"outputBehavior",
	"stableTiers",
	"annualBilling",
	"cancelSubscription",
	"refundPolicy",
	"commercialUse",
] as const;

export const CREATE_FAQ_KEYS = [
	"formats",
	"guestVsFree",
	"editTiers",
	"creditReservation",
	"failedEdits",
	"privateUploads",
	"outputBehavior",
	"commercialUse",
] as const satisfies readonly (typeof HOME_FAQ_KEYS)[number][];

export const PRICING_FAQ_KEYS = [
	"guestVsFree",
	"editTiers",
	"creditReservation",
	"failedEdits",
	"annualBilling",
	"cancelSubscription",
	"refundPolicy",
	"commercialUse",
] as const satisfies readonly (typeof HOME_FAQ_KEYS)[number][];

export type HomeFaqKey = (typeof HOME_FAQ_KEYS)[number];
