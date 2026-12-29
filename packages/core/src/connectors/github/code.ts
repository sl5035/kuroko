import type { CodeReader } from "../contract"
import { StreamGoneError } from "../errors"
import { readBody } from "../transport"
import type { Client } from "./client"
import { eventTime } from "./names"
import { branchSchema, codeRepositorySchema, contentsSchema, treeSchema } from "./schemas"
import { isRepositoryId, repositoryPath, STREAM_GONE } from "./streams"

// How git marks a link in a tree: its content is the path it leads to, and no file's text.
const LINK_MODE = "120000"

/** Reads the code of a repository: its newest commit and its files by REST, and the files' contents a batch to a query. */
export function createCodeReader(client: Client): CodeReader {
  return {
    async newest(container, signal) {
      if (!isRepositoryId(container)) throw new StreamGoneError()
      const found = await client.get(repositoryPath(container), signal, { meanings: STREAM_GONE })
      const repository = readBody(found, codeRepositorySchema)
      const branch = repository.default_branch
      const reply = await client.get(`${repositoryPath(container)}/branches/${encodeURIComponent(branch)}`, signal, { reads: [200, 404] })
      // The repository was there a moment ago: its main branch is not only while nothing was ever committed to it.
      if (reply.status === 404) return null
      const { commit } = readBody(reply, branchSchema)
      return {
        name: repository.full_name,
        url: repository.html_url.replace(/\/+$/, ""),
        visibility: repository.private ? "private" : "public",
        branch,
        commit: commit.sha,
        committedAt: eventTime(commit.commit.committer.date),
        containerRef: repository.node_id,
        filesRef: commit.commit.tree.sha
      }
    },
    async files(container, { filesRef }, signal) {
      const reply = await client.get(`${repositoryPath(container)}/git/trees/${filesRef}?recursive=1`, signal, { meanings: STREAM_GONE })
      const { truncated, tree } = readBody(reply, treeSchema)
      if (truncated) return null
      return tree.flatMap(({ path, mode, type, sha, size = 0 }) =>
        type === "blob" && mode !== LINK_MODE ? [{ path, blob: sha, bytes: size }] : []
      )
    },
    async texts({ containerRef }, blobs, signal) {
      const asked = blobs.map((blob, index) => `b${index}: object(oid: "${blob}") { ...content }`).join(" ")
      const query = `query($id: ID!) { node(id: $id) { ... on Repository { ${asked} } } } fragment content on Blob { text isTruncated }`
      const { node } = await client.query(query, { id: containerRef }, contentsSchema, signal)
      return blobs.map((blob, index) => {
        const content = node[`b${index}`]
        return { blob, text: content?.isTruncated === true ? null : (content?.text ?? null) }
      })
    },
    holdUntil: () => client.holdUntil()
  }
}
