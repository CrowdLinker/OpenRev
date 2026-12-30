import { onlyPostgres } from "./split";

onlyPostgres();
await import("./erase-steps.test");
