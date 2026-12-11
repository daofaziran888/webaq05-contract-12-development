#!/usr/bin/env node
import { resolve } from 'node:path'
import {
  pack,
  verify,
  sources,
  trace,
  compare,
  locate,
  recordDeployment,
  recordIncident,
  resolveIncident,
} from './release-core.mjs'
import { HANDOVER_ACTION_NAMES, NAMESPACE_ACTIONS, handoverCommand } from './handover.mjs'

const [action, ...args] = process.argv.slice(2)

async function main() {
  // 现场简报故障的单故障受控交班（角色、撤回、凭据等见 scripts/handover.mjs）。
  if (action === 'handover' || action === 'ho' || NAMESPACE_ACTIONS.has(action) || HANDOVER_ACTION_NAMES.has(action)) {
    const result = await handoverCommand(action, args)
    console.log(JSON.stringify(result, null, 2))
    return
  }

  let result
  if (action === 'pack' && args.length === 3) result = await pack(args[0], resolve(args[1]), resolve(args[2]))
  else if (action === 'verify' && args.length === 1) result = await verify(resolve(args[0]))
  else if (action === 'sources' && args.length === 2) result = await sources(resolve(args[0]), args[1])
  else if (action === 'trace' && args.length === 4) result = await trace(resolve(args[0]), args[1], args[2], args[3])
  else if (action === 'compare' && args.length === 2) result = await compare(resolve(args[0]), resolve(args[1]))
  else if (action === 'locate' && args.length === 3) result = await locate(resolve(args[0]), args[1], args[2])
  else if (action === 'deploy' && args.length === 4) result = await recordDeployment(resolve(args[0]), args[1], args[2], resolve(args[3]))
  else if (action === 'report' && args.length === 6) result = await recordIncident(resolve(args[0]), args[1], args[2], args[3], args[4], args[5])
  else if (action === 'resolve' && args.length === 2) result = await resolveIncident(resolve(args[0]), args[1])
  else {
    throw new Error('用法：release-set.mjs pack <编号> <构建目录> <交接目录> | verify <交接目录> | sources <交接目录> <公开脚本> | trace <交接目录> <公开脚本> <行> <列> | compare <上一版交接目录> <候选交接目录> | locate <交接目录的上级目录> <公开文件> <SHA-256> | deploy <值班档案目录> <发布回执编号> <部署渠道> <交接目录> | report <值班档案目录> <故障号> <发布回执编号> <公开脚本> <行> <列> | resolve <值班档案目录> <故障号> | ho-grant <档案> <简报原号> --route joint|delegate ...（受控交班，详见 README“现场简报故障受控交班”）')
  }
  console.log(JSON.stringify(result, null, 2))
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
