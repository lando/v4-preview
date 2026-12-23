from fastapi import FastAPI, Request

app = FastAPI()


@app.get("/items/")
def items(request: Request):
    return {"url": str(request.url_for("items"))}
