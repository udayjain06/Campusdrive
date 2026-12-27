module.exports = function handler(_req, res) {
  const sha = (process.env.VERCEL_GIT_COMMIT_SHA || "localdev").slice(0, 7);
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(
    JSON.stringify({
      roll_no: "2500320101255",
      problem: 3,
      commit: sha,
    })
  );
};
