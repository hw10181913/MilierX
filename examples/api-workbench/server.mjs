// Run with Node.js. This read-only example listens on loopback only.
import { createServer } from "node:http";

const projects = [
  { id: 17, name: "MilierX", ready: true },
  { id: 24, name: "MilierDesk", ready: true },
];
const server = createServer((req, res) => {
  function json(status, data) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
  }
  if (req.method !== "GET") return json(405, { error: "GET_ONLY" });
  if (req.url === "/projects?limit=2") return json(200, { items: projects });
  const project = projects.find((item) => req.url === "/projects/" + item.id);
  if (project) return json(200, project);
  json(404, { error: "PROJECT_NOT_FOUND" });
});
server.on("error", (error) => {
  console.error("示例服务启动失败，请确认本机 18326 端口可用。", error.code);
  process.exitCode = 1;
});
server.listen(18326, "127.0.0.1", () => {
  console.log("本地示例正在运行 http://127.0.0.1:18326 。在接口工作台导入 local.postman_collection.json，按 Ctrl+C 关闭服务。");
});
