import test from "node:test";
import assert from "node:assert/strict";

import {
  fetchCatalog,
  normalizeCatalogRows,
} from "../src/catalog.mjs";

test("normalizes grouped and flat teaching-class responses", () => {
  const grouped = normalizeCatalogRows(
    [
      {
        KCH: "B01",
        KCM: "课程甲",
        tcList: [
          {
            JXBID: "class-a",
            KXH: "01",
            SKJS: "教师甲",
            secretVal: "secret-a",
            KRL: 50,
            YXRS: "12",
            SFYX: "0",
            SFYM: "1",
            SFCT: "0",
            hasTest: "0",
          },
        ],
      },
    ],
    "TJKC",
  );
  const flat = normalizeCatalogRows(
    [
      {
        JXBID: "class-b",
        KCH: "B02",
        KCM: "课程乙",
        SKJS: "教师乙",
        secretVal: "secret-b",
        SFYX: "1",
      },
    ],
    "XGKC",
  );

  assert.equal(grouped[0].courseName, "课程甲");
  assert.equal(grouped[0].alreadySelected, false);
  assert.equal(grouped[0].full, true);
  assert.equal(grouped[0].capacity, 50);
  assert.equal(grouped[0].selectedCount, 12);
  assert.equal(flat[0].clazzId, "class-b");
  assert.equal(flat[0].alreadySelected, true);
});

test("catalog fetch paginates and public snapshots omit secretVal", async () => {
  const requests = [];
  const client = {
    async postJson(endpoint, payload) {
      requests.push({ endpoint, payload });
      if (payload.teachingClassType === "TJKC") {
        return payload.pageNumber === 1
          ? {
              code: 200,
              data: {
                total: 2,
                rows: [
                  {
                    KCH: "B01",
                    KCM: "课程甲",
                    tcList: [{ JXBID: "class-a", secretVal: "secret-a" }],
                  },
                ],
              },
            }
          : {
              code: 200,
              data: {
                total: 2,
                rows: [
                  {
                    KCH: "B01",
                    KCM: "课程甲",
                    tcList: [{ JXBID: "class-b", secretVal: "secret-b" }],
                  },
                ],
              },
            };
      }
      return {
        code: 200,
        data: {
          total: 1,
          rows: [{ JXBID: "class-c", secretVal: "secret-c" }],
        },
      };
    },
  };

  const catalog = await fetchCatalog(client, {
    types: ["TJKC", "ALLKC"],
    pageSize: 1,
  });

  assert.equal(catalog.size, 3);
  assert.equal(catalog.get("class-b").secretVal, "secret-b");
  assert.equal(requests.filter((item) => item.endpoint === "/elective/clazz/list").length, 3);
  assert.equal(requests[0].payload.campus, "1");
  assert.equal(requests.at(-1).payload.campus, undefined);
  assert.equal(JSON.stringify(catalog.publicSnapshot()).includes("secret-"), false);
});
