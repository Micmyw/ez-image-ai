import { protectedProcedure } from "../../../orpc/procedures";
import { readCreditAccount } from "../lib/credit-account";

export const getCreditAccount = protectedProcedure
	.route({ method: "GET", path: "/media/credits", tags: ["Media"] })
	.handler(async ({ context: { user, responseHeaders } }) => {
		responseHeaders?.set("Cache-Control", "private, no-store");
		return (await readCreditAccount(user, "api")).account;
	});
