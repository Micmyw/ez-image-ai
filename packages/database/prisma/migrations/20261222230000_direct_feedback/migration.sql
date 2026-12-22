-- AlterTable
ALTER TABLE "support_ticket" ADD COLUMN     "feedbackEmail" TEXT,
ADD COLUMN     "feedbackKey" TEXT,
ALTER COLUMN "createdByUserId" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "support_ticket_feedbackKey_key" ON "support_ticket"("feedbackKey");

-- Keep all existing customer and organization ownership requirements. Only a
-- direct feedback receipt may have no owner, and it can never be a team ticket.
ALTER TABLE "support_ticket" ADD CONSTRAINT "support_ticket_feedback_scope_check" CHECK (
    ("feedbackKey" IS NULL AND "feedbackEmail" IS NULL AND "createdByUserId" IS NOT NULL)
    OR ("feedbackKey" IS NOT NULL AND "organizationId" IS NULL AND "requestKey" = 'feedback/' || "feedbackKey")
);
