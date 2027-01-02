import { generateMachineKey } from '../lib/machine-key.js'

/** Test-only: the machine key a test process opens, signs and saves boards with, where which machine it is does not matter. */
export const machineKey = generateMachineKey()
