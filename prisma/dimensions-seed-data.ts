// Generic bootstrap dimensions. A fresh install ships with exactly ONE default entity so
// Receipt.entityId (NOT NULL) always resolves via defaultEntityId(); operators import their
// real entities/departments via Admin → Configuration.
export const DIMENSION_ENTITIES = [{ name: "Default", code: "DEFAULT", isDefault: true }];
export const DIMENSION_DEPARTMENTS: { code: string; name: string }[] = [];
