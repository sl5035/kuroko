import http from "node:http"

/** How a listener answered a request. */
export interface Answered {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

/** Sends one request on a connection of its own, as a browser does; rejects with the connection's error where nothing answers. */
export function httpRequest(url: string, method = "GET"): Promise<Answered> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, agent: false }, (response) => {
      let body = ""
      response.setEncoding("utf8")
      response.on("data", (chunk: string) => {
        body += chunk
      })
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }))
    })
    request.on("error", reject)
    request.end()
  })
}
