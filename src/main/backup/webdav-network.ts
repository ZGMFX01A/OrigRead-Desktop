import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export type NetworkCost = 'unmetered' | 'metered' | 'unknown'

export async function networkCost(): Promise<NetworkCost> {
  const run = promisify(execFile)
  const opts = { windowsHide: true, timeout: 8000 }
  try {
    if (process.platform === 'win32') {
      const command = '[Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]::GetInternetConnectionProfile().GetConnectionCost().NetworkCostType.ToString()'
      const {stdout} = await run('powershell.exe', ['-NoProfile','-NonInteractive','-Command',command], opts)
      switch (stdout.trim()) {
        case 'Unrestricted': return 'unmetered'
        case 'Fixed': case 'Variable': return 'metered'
        default: return 'unknown'
      }
    }
    if (process.platform === 'linux') {
      const {stdout} = await run('nmcli', ['-t','-f','GENERAL.DEVICE,GENERAL.METERED,IP4.GATEWAY,IP6.GATEWAY','device','show'], {...opts, env:{...process.env, LC_ALL:'C'}})
      const routes = stdout.split(/^GENERAL\.DEVICE:/m).filter(row => /^IP[46]\.GATEWAY:[^-\s]/m.test(row))
      if (routes.some(row => /^GENERAL\.METERED:yes/m.test(row))) return 'metered'
      if (routes.length && routes.every(row => /^GENERAL\.METERED:no/m.test(row))) return 'unmetered'
    }
    if (process.platform === 'darwin') {
      const {stdout} = await run('/usr/sbin/scutil', ['--nwi'], opts)
      if (/Expensive|Constrained/i.test(stdout)) return 'metered'
      if (/\bReachable\b/.test(stdout)) return 'unmetered'
    }
  } catch {
    return 'unknown'
  }
  return 'unknown'
}
