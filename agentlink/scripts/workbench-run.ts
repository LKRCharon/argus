import { launch } from "../packages/desktop-bridge/src/workbench/scopes";

process.exitCode = await launch(process.argv.slice(2));
