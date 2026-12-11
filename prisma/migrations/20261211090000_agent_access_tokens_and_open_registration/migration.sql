-- Agent access from Settings: personal access tokens are grants with no client, and apps may
-- register themselves (RFC 7591) as public clients that use PKCE instead of a secret.

-- AlterTable
ALTER TABLE "OAuthClient" ADD COLUMN     "registeredFromHash" TEXT,
ADD COLUMN     "registration" TEXT NOT NULL DEFAULT 'operator',
ALTER COLUMN "clientSecretHash" DROP NOT NULL;

-- AlterTable
ALTER TABLE "OAuthGrant" ADD COLUMN     "expiresAt" TIMESTAMP(3),
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'oauth',
ADD COLUMN     "name" TEXT,
ADD COLUMN     "tokenHash" TEXT,
ADD COLUMN     "tokenHint" TEXT,
ALTER COLUMN "clientId" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "OAuthClient_registration_createdAt_idx" ON "OAuthClient"("registration", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "OAuthGrant_tokenHash_key" ON "OAuthGrant"("tokenHash");

-- CreateIndex
CREATE INDEX "OAuthGrant_userId_kind_idx" ON "OAuthGrant"("userId", "kind");

-- An OAuth grant always names its client and holds no token; a personal token never has a client.
ALTER TABLE "OAuthGrant" ADD CONSTRAINT "OAuthGrant_kind_check" CHECK (
  ("kind" = 'oauth' AND "clientId" IS NOT NULL AND "tokenHash" IS NULL)
  OR ("kind" = 'token' AND "clientId" IS NULL AND "tokenHash" IS NOT NULL AND "name" IS NOT NULL)
);

-- Writing to the ledger is never open-ended.
ALTER TABLE "OAuthGrant" ADD CONSTRAINT "OAuthGrant_write_expires_check" CHECK (
  NOT ('ledger:write' = ANY("scopes")) OR "expiresAt" IS NOT NULL OR "kind" = 'oauth'
);

ALTER TABLE "OAuthClient" ADD CONSTRAINT "OAuthClient_registration_check" CHECK (
  "registration" IN ('operator', 'dynamic') AND ("registration" = 'dynamic' OR "clientSecretHash" IS NOT NULL)
);
