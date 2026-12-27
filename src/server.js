import app, { port } from "./app.js";

app.listen(port, () => {
  console.log(`BechaBuy API listening on port ${port}`);
});

export default app;
