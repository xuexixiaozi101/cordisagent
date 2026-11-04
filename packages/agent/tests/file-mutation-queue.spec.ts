import { describe, expect, it } from 'vitest'
import { FileMutationQueue } from '../src/index.js'

describe('file mutation queue', () => {
  it('serialises tasks for the same path and lets different paths overlap', async () => {
    const queue = new FileMutationQueue()
    const order: string[] = []
    const first = queue.run('/a', async () => {
      await new Promise(resolve => setTimeout(resolve, 30))
      order.push('a1')
    })
    const second = queue.run('/a', async () => {
      order.push('a2')
    })
    const other = queue.run('/b', async () => {
      order.push('b1')
    })
    await Promise.all([first, second, other])
    expect(order.filter(item => item.startsWith('a'))).toEqual(['a1', 'a2'])
    expect(order).toContain('b1')
  })

  it('keeps running after a failed task', async () => {
    const queue = new FileMutationQueue()
    await expect(queue.run('/x', () => {
      throw new Error('boom')
    })).rejects.toThrow('boom')
    await expect(queue.run('/x', () => 'ok')).resolves.toBe('ok')
  })
})
