#!/usr/bin/env node
import controllerRuntime from '../application/control/controllerRuntime.js';

try { controllerRuntime(process.env); } catch (error) { process.stderr.write(`controller: ${error.name}\n`); process.exitCode = 1; }
