import app, { port } from "./app.js";

app.listen(port, () => {
  console.log(`Bechedaw.com API listening on port ${port}`);
});

export default app;
