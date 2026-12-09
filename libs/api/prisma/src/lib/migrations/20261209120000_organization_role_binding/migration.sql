-- A membership's role and an invitation's role belong to the same organization as the membership
-- or the invitation, by any path (application code, generated CRUD, raw SQL). The application
-- checks this before it writes; the trigger keeps the invariant when a path forgets to.
--
-- Only new and changed rows are checked. Existing rows are left as they are: list any that break
-- the rule with the queries in the upgrade note and correct them by hand.
CREATE OR REPLACE FUNCTION "organization_role_binding"() RETURNS trigger AS $$
BEGIN
  IF NEW."roleId" IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "Role"
    WHERE "id" = NEW."roleId" AND "organizationId" = NEW."organizationId"
  ) THEN
    RAISE EXCEPTION 'The role does not belong to this organization' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "OrganizationMember_role_binding"
BEFORE INSERT OR UPDATE OF "roleId", "organizationId" ON "OrganizationMember"
FOR EACH ROW
EXECUTE FUNCTION "organization_role_binding"();

CREATE TRIGGER "Invite_role_binding"
BEFORE INSERT OR UPDATE OF "roleId", "organizationId" ON "Invite"
FOR EACH ROW
EXECUTE FUNCTION "organization_role_binding"();
