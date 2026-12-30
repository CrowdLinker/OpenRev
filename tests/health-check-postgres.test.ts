import { onlyPostgres } from "./split";

onlyPostgres();
await import("./health-check.test");
