import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PromptResponse } from '@comfyorg/api-client/types'
import type { WidgetCatalog } from '@comfyorg/comfy-multi-player'

import workflow from '@e2e/assets/subgraphs/subgraph-with-preview-node.json' with { type: 'json' }
import { VueNodeHelpers } from '@e2e/fixtures/VueNodeHelpers'
import { HostDoc } from '@e2e/fixtures/agentConversationHostDoc'
import { AgentFollowerHostSocket } from '@e2e/fixtures/agentFollowerHostSocket'
import {
  agentTest as test,
  bootAgentApp,
  mockAgentTurnApi,
  mockWorkflowPersistence
} from '@e2e/fixtures/agentPanelFixture'
import { AgentPanel } from '@e2e/fixtures/components/AgentPanel'
import { Topbar } from '@e2e/fixtures/components/Topbar'
import { agentReplayNodeDefs } from '@e2e/fixtures/data/agentReplayNodeDefs'
import { jsonRoute } from '@e2e/fixtures/utils/jsonRoute'

// https://linear.app/comfyorg/issue/FRONT-5262
const WORKFLOW_ID = '52620000-0000-4000-8000-000000000001'
const DEFINITION = workflow.definitions.subgraphs[0]
const CATALOG: WidgetCatalog = {
  types: {
    LoadImage: { widget_order: ['image', 'upload'] },
    SaveImage: { widget_order: ['filename_prefix'] }
  }
}

const NODE_DEFS = {
  LoadImage: agentReplayNodeDefs.LoadImage,
  SaveImage: agentReplayNodeDefs.SaveImage
}

function savedWorkflow(linkFormat: 'object' | 'array') {
  const links = DEFINITION.links.map((link) =>
    linkFormat === 'array'
      ? [
          link.id,
          link.origin_id,
          link.origin_slot,
          link.target_id,
          link.target_slot,
          link.type
        ]
      : link
  )
  return {
    ...workflow,
    definitions: { subgraphs: [{ ...DEFINITION, links }] }
  }
}

async function importWorkflow(page: Page, name: string, saved: unknown) {
  const input = page.locator('#comfy-file-input')
  await input.setInputFiles({
    name: `${name}.json`,
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(saved))
  })
  await expect(input).toHaveValue('')
}

async function enterAndCheckLink(page: Page) {
  const vueNodes = new VueNodeHelpers(page)
  await expect(vueNodes.getSubgraphEnterButton('5')).toBeVisible()
  await vueNodes.enterSubgraph('5')
  await expect(
    page.getByTestId('node-title').getByText('Save Image', { exact: true })
  ).toBeVisible()
  const expectLink = expect.configure({ soft: true })
  await expectLink
    .poll(() =>
      page.evaluate((definitionId) => {
        const canvas = window.app?.canvas
        const graph = canvas?.graph
        if (!canvas || graph?.id !== definitionId) return []
        return [...graph.links.values()]
          .filter((link) => canvas.renderedPaths.has(link))
          .map(({ origin_id, target_id }) => [
            String(origin_id),
            String(target_id)
          ])
      }, DEFINITION.id)
    )
    .toEqual([['-10', '10']])
}

test.describe(
  'Saved subgraph links (FRONT-5262)',
  { tag: ['@cloud', '@agent', '@canvas', '@subgraph', '@vue-nodes'] },
  () => {
    const cases = [
      { linkFormat: 'object', attachAgent: false },
      { linkFormat: 'array', attachAgent: false },
      { linkFormat: 'object', attachAgent: true },
      { linkFormat: 'array', attachAgent: true }
    ] as const

    for (const { linkFormat, attachAgent } of cases) {
      const mode = attachAgent ? 'with Agent attached' : 'in the editor alone'

      test(`reopens and runs ${linkFormat}-form links ${mode}`, async ({
        page
      }) => {
        test.setTimeout(60_000)
        const saved = savedWorkflow(linkFormat)
        const name = `Saved subgraph ${linkFormat}`
        const socket = attachAgent
          ? new AgentFollowerHostSocket(
              page,
              WORKFLOW_ID,
              new HostDoc(WORKFLOW_ID, saved, CATALOG),
              'apply'
            )
          : undefined
        await socket?.install()

        const submitted: unknown[] = []
        await page.setViewportSize({ width: 1920, height: 1280 })
        await bootAgentApp(page, attachAgent, {
          objectInfo: NODE_DEFS,
          settings: { 'Comfy.VueNodes.Enabled': true },
          beforeNavigate: async (page) => {
            await mockAgentTurnApi(page, {
              message_id: '52620000-0000-4000-8000-000000000002',
              thread_id: '52620000-0000-4000-8000-000000000003',
              workflow_id: WORKFLOW_ID
            })
            await mockWorkflowPersistence(page, WORKFLOW_ID)
            await page.route('**/api/prompt', async (route) => {
              if (route.request().method() !== 'POST') return route.fallback()
              submitted.push(route.request().postDataJSON())
              const accepted: PromptResponse = {
                prompt_id: '52620000-0000-4000-8000-000000000004',
                number: submitted.length,
                node_errors: {}
              }
              await route.fulfill(jsonRoute(accepted))
            })
          }
        })

        const panel = new AgentPanel(page)
        const topbar = new Topbar(page)

        await test.step('Open the saved file', async () => {
          await importWorkflow(page, name, saved)
          await expect(topbar.getWorkflowTab(name)).toBeVisible()
          if (socket) {
            await panel.open()
            await panel.sendMessage('Take a look at this workflow')
            await socket.waitForSubscribe()
          }
        })

        await test.step('The saved interior connection is painted', async () => {
          await enterAndCheckLink(page)
        })

        await test.step('Close and reopen the saved file', async () => {
          await topbar.closeWorkflowTab(name)
          await page.getByRole('button', { name: 'Close anyway' }).click()
          await expect(topbar.getWorkflowTab(name)).toHaveCount(0)
          await importWorkflow(page, name, saved)
          await expect(topbar.getWorkflowTab(name)).toBeVisible()
          if (socket) await expect(panel.root).toBeVisible()
          await enterAndCheckLink(page)
        })

        await test.step('Run submits a Save Image input connected to Load Image', async () => {
          await page.getByRole('button', { name: 'Run', exact: true }).click()
          await expect
            .poll(() => submitted)
            .toEqual([
              expect.objectContaining({
                prompt: expect.objectContaining({
                  '5:10': expect.objectContaining({
                    class_type: 'SaveImage',
                    inputs: expect.objectContaining({ images: ['11', 0] })
                  }),
                  '11': expect.objectContaining({ class_type: 'LoadImage' })
                })
              })
            ])
        })
      })
    }
  }
)
