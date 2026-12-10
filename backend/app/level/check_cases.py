"""Answers with known marks, one set per language, for the Level Lab's marking check (app/level/ai_check.py).

Each set has ten typed meanings and three translated sentences (two words judged in each), 16 verdicts in all. They
probe what the test needs from a marker: synonyms and fuller phrasings are right, any real sense of the word counts, a
small English spelling mistake is forgiven, a category is only partly right, and a related thing, an opposite, a false
friend or the meaning of a look-alike word is wrong. The words are everyday ones, so the expected marks are not in
doubt. The dictionary is not used here: every verdict comes from the AI.
"""

from __future__ import annotations

from typing import Any

# typed: (word, reading, meanings, answer, expected); sentences: (sentence, reference, words, answer, expected verdicts)
FOUND = "My neighbour found the key last night."
YARD = "The kids are playing in the yard behind the house."
LOOKING = "She is looking for the bus since one day."

CASES: dict[str, dict[str, list[Any]]] = {
    "de": {
        "typed": [
            ("Haus", "", ["house", "home"], "a building where people live", "right"),
            ("schnell", "", ["fast", "quick"], "speedy", "right"),
            ("Schlüssel", "", ["key"], "kee", "right"),
            ("Pferd", "", ["horse"], "animal", "partial"),
            ("Stuhl", "", ["chair"], "table", "wrong"),
            ("Leistung", "", ["performance", "achievement"], "pipe, wire", "wrong"),
            ("vergessen", "", ["to forget"], "forgetting", "right"),
            ("Bruder", "", ["brother"], "sister", "wrong"),
            ("Wolke", "", ["cloud"], "clouds", "right"),
            ("arm", "", ["poor"], "arm, the body part", "wrong"),
        ],
        "sentences": [
            ("Mein Nachbar hat gestern Abend den Schlüssel verloren.", "My neighbour lost the key last night.",
             ["Nachbar", "verloren"], FOUND, ["right", "wrong"]),
            ("Die Kinder spielen im Garten hinter dem Haus.", "The children are playing in the garden behind the house.",
             ["Garten", "hinter"], YARD, ["right", "right"]),
            ("Sie wartet seit einer Stunde auf den Bus.", "She has been waiting for the bus for an hour.",
             ["wartet", "Stunde"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "es": {
        "typed": [
            ("casa", "", ["house", "home"], "a building where people live", "right"),
            ("rápido", "", ["fast", "quick"], "speedy", "right"),
            ("llave", "", ["key"], "kee", "right"),
            ("caballo", "", ["horse"], "animal", "partial"),
            ("silla", "", ["chair"], "table", "wrong"),
            ("cansado", "", ["tired"], "married", "wrong"),
            ("olvidar", "", ["to forget"], "forgetting", "right"),
            ("hermano", "", ["brother"], "sister", "wrong"),
            ("nube", "", ["cloud"], "clouds", "right"),
            ("embarazada", "", ["pregnant"], "embarrassed", "wrong"),
        ],
        "sentences": [
            ("Mi vecino perdió la llave ayer por la noche.", "My neighbour lost the key last night.",
             ["vecino", "perdió"], FOUND, ["right", "wrong"]),
            ("Los niños juegan en el jardín detrás de la casa.", "The children are playing in the garden behind the house.",
             ["jardín", "detrás"], YARD, ["right", "right"]),
            ("Ella espera el autobús desde hace una hora.", "She has been waiting for the bus for an hour.",
             ["espera", "hora"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "fr": {
        "typed": [
            ("maison", "", ["house", "home"], "a building where people live", "right"),
            ("vite", "", ["quickly", "fast"], "rapidly", "right"),
            ("clé", "", ["key"], "kee", "right"),
            ("cheval", "", ["horse"], "animal", "partial"),
            ("chaise", "", ["chair"], "table", "wrong"),
            ("poisson", "", ["fish"], "poison", "wrong"),
            ("oublier", "", ["to forget"], "forgetting", "right"),
            ("frère", "", ["brother"], "sister", "wrong"),
            ("nuage", "", ["cloud"], "clouds", "right"),
            ("librairie", "", ["bookshop", "bookstore"], "library", "wrong"),
        ],
        "sentences": [
            ("Mon voisin a perdu la clé hier soir.", "My neighbour lost the key last night.",
             ["voisin", "perdu"], FOUND, ["right", "wrong"]),
            ("Les enfants jouent dans le jardin derrière la maison.", "The children are playing in the garden behind the house.",
             ["jardin", "derrière"], YARD, ["right", "right"]),
            ("Elle attend le bus depuis une heure.", "She has been waiting for the bus for an hour.",
             ["attend", "heure"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "it": {
        "typed": [
            ("casa", "", ["house", "home"], "a building where people live", "right"),
            ("veloce", "", ["fast", "quick"], "speedy", "right"),
            ("chiave", "", ["key"], "kee", "right"),
            ("cavallo", "", ["horse"], "animal", "partial"),
            ("sedia", "", ["chair"], "table", "wrong"),
            ("camera", "", ["room", "bedroom"], "camera, for taking photos", "wrong"),
            ("dimenticare", "", ["to forget"], "forgetting", "right"),
            ("fratello", "", ["brother"], "sister", "wrong"),
            ("nuvola", "", ["cloud"], "clouds", "right"),
            ("parenti", "", ["relatives"], "mother and father", "wrong"),
        ],
        "sentences": [
            ("Il mio vicino ha perso la chiave ieri sera.", "My neighbour lost the key last night.",
             ["vicino", "perso"], FOUND, ["right", "wrong"]),
            ("I bambini giocano nel giardino dietro la casa.", "The children are playing in the garden behind the house.",
             ["giardino", "dietro"], YARD, ["right", "right"]),
            ("Lei aspetta l'autobus da un'ora.", "She has been waiting for the bus for an hour.",
             ["aspetta", "ora"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "pt": {
        "typed": [
            ("casa", "", ["house", "home"], "a building where people live", "right"),
            ("rápido", "", ["fast", "quick"], "speedy", "right"),
            ("chave", "", ["key"], "kee", "right"),
            ("cavalo", "", ["horse"], "animal", "partial"),
            ("cadeira", "", ["chair"], "table", "wrong"),
            ("puxar", "", ["to pull"], "to push", "wrong"),
            ("esquecer", "", ["to forget"], "forgetting", "right"),
            ("irmão", "", ["brother"], "sister", "wrong"),
            ("nuvem", "", ["cloud"], "clouds", "right"),
            ("esquisito", "", ["strange", "weird"], "exquisite", "wrong"),
        ],
        "sentences": [
            ("O meu vizinho perdeu a chave ontem à noite.", "My neighbour lost the key last night.",
             ["vizinho", "perdeu"], FOUND, ["right", "wrong"]),
            ("As crianças brincam no jardim atrás da casa.", "The children are playing in the garden behind the house.",
             ["jardim", "atrás"], YARD, ["right", "right"]),
            ("Ela espera o ônibus há uma hora.", "She has been waiting for the bus for an hour.",
             ["espera", "hora"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "ro": {
        "typed": [
            ("casă", "", ["house", "home"], "a building where people live", "right"),
            ("repede", "", ["quickly", "fast"], "rapidly", "right"),
            ("cheie", "", ["key"], "kee", "right"),
            ("cal", "", ["horse"], "animal", "partial"),
            ("scaun", "", ["chair"], "table", "wrong"),
            ("magazin", "", ["shop", "store"], "magazine", "wrong"),
            ("uita", "", ["to forget"], "forgetting", "right"),
            ("frate", "", ["brother"], "sister", "wrong"),
            ("nor", "", ["cloud"], "clouds", "right"),
            ("mare", "", ["big", "large", "sea"], "a female horse", "wrong"),
        ],
        "sentences": [
            ("Vecinul meu a pierdut cheia aseară.", "My neighbour lost the key last night.",
             ["Vecinul", "pierdut"], FOUND, ["right", "wrong"]),
            ("Copiii se joacă în grădina din spatele casei.", "The children are playing in the garden behind the house.",
             ["grădina", "spatele"], YARD, ["right", "right"]),
            ("Ea așteaptă autobuzul de o oră.", "She has been waiting for the bus for an hour.",
             ["așteaptă", "oră"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "ru": {
        "typed": [
            ("дом", "", ["house", "home"], "a building where people live", "right"),
            ("быстрый", "", ["fast", "quick"], "speedy", "right"),
            ("ключ", "", ["key"], "kee", "right"),
            ("лошадь", "", ["horse"], "animal", "partial"),
            ("стул", "", ["chair"], "table", "wrong"),
            ("магазин", "", ["shop", "store"], "magazine", "wrong"),
            ("забыть", "", ["to forget"], "forgetting", "right"),
            ("брат", "", ["brother"], "sister", "wrong"),
            ("облако", "", ["cloud"], "clouds", "right"),
            ("фамилия", "", ["surname", "last name"], "family", "wrong"),
        ],
        "sentences": [
            ("Мой сосед вчера вечером потерял ключ.", "My neighbour lost the key last night.",
             ["сосед", "потерял"], FOUND, ["right", "wrong"]),
            ("Дети играют в саду за домом.", "The children are playing in the garden behind the house.",
             ["саду", "за"], YARD, ["right", "right"]),
            ("Она ждёт автобус уже час.", "She has been waiting for the bus for an hour.",
             ["ждёт", "час"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "ar": {
        "typed": [
            ("بيت", "", ["house", "home"], "a building where people live", "right"),
            ("سريع", "", ["fast", "quick"], "speedy", "right"),
            ("مفتاح", "", ["key"], "kee", "right"),
            ("حصان", "", ["horse"], "animal", "partial"),
            ("كرسي", "", ["chair"], "table", "wrong"),
            ("كتاب", "", ["book"], "office, desk", "wrong"),
            ("نسي", "", ["to forget"], "forgetting", "right"),
            ("أخ", "", ["brother"], "sister", "wrong"),
            ("سحابة", "", ["cloud"], "clouds", "right"),
            ("قلب", "", ["heart"], "dog", "wrong"),
        ],
        "sentences": [
            ("فقد جاري المفتاح مساء أمس.", "My neighbour lost the key yesterday evening.",
             ["جاري", "فقد"], FOUND, ["right", "wrong"]),
            ("يلعب الأطفال في الحديقة خلف البيت.", "The children are playing in the garden behind the house.",
             ["الحديقة", "خلف"], YARD, ["right", "right"]),
            ("هي تنتظر الحافلة منذ ساعة.", "She has been waiting for the bus for an hour.",
             ["تنتظر", "ساعة"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "hi": {
        "typed": [
            ("घर", "", ["house", "home"], "a building where people live", "right"),
            ("तेज़", "", ["fast", "quick", "sharp"], "speedy", "right"),
            ("चाबी", "", ["key"], "kee", "right"),
            ("घोड़ा", "", ["horse"], "animal", "partial"),
            ("कुर्सी", "", ["chair"], "table", "wrong"),
            ("कल", "", ["yesterday"], "tomorrow", "right"),
            ("भूलना", "", ["to forget"], "forgetting", "right"),
            ("भाई", "", ["brother"], "sister", "wrong"),
            ("बादल", "", ["cloud"], "clouds", "right"),
            ("कमरा", "", ["room"], "camera", "wrong"),
        ],
        "sentences": [
            ("मेरे पड़ोसी ने कल रात चाबी खो दी।", "My neighbour lost the key last night.",
             ["पड़ोसी", "खो"], FOUND, ["right", "wrong"]),
            ("बच्चे घर के पीछे बगीचे में खेल रहे हैं।", "The children are playing in the garden behind the house.",
             ["बगीचे", "पीछे"], YARD, ["right", "right"]),
            ("वह एक घंटे से बस का इंतज़ार कर रही है।", "She has been waiting for the bus for an hour.",
             ["इंतज़ार", "घंटे"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "bn": {
        "typed": [
            ("বাড়ি", "", ["house", "home"], "a building where people live", "right"),
            ("দ্রুত", "", ["fast", "quick"], "speedy", "right"),
            ("চাবি", "", ["key"], "kee", "right"),
            ("ঘোড়া", "", ["horse"], "animal", "partial"),
            ("মাছ", "", ["fish"], "meat", "wrong"),
            ("কাল", "", ["yesterday"], "tomorrow", "right"),
            ("ভুলে যাওয়া", "", ["to forget"], "forgetting", "right"),
            ("ভাই", "", ["brother"], "sister", "wrong"),
            ("মেঘ", "", ["cloud"], "clouds", "right"),
            ("বাঘ", "", ["tiger"], "bag", "wrong"),
        ],
        "sentences": [
            ("আমার প্রতিবেশী কাল রাতে চাবিটা হারিয়ে ফেলেছে।", "My neighbour lost the key last night.",
             ["প্রতিবেশী", "হারিয়ে"], FOUND, ["right", "wrong"]),
            ("বাচ্চারা বাড়ির পেছনের বাগানে খেলছে।", "The children are playing in the garden behind the house.",
             ["বাগানে", "পেছনের"], YARD, ["right", "right"]),
            ("সে এক ঘণ্টা ধরে বাসের জন্য অপেক্ষা করছে।", "She has been waiting for the bus for an hour.",
             ["অপেক্ষা", "ঘণ্টা"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "zh": {
        "typed": [
            ("房子", "", ["house"], "a building where people live", "right"),
            ("快", "", ["fast", "quick"], "speedy", "right"),
            ("钥匙", "", ["key"], "kee", "right"),
            ("马", "", ["horse"], "animal", "partial"),
            ("椅子", "", ["chair"], "table", "wrong"),
            ("太太", "", ["wife", "Mrs."], "too much", "wrong"),
            ("忘记", "", ["to forget"], "forgetting", "right"),
            ("哥哥", "", ["older brother"], "sister", "wrong"),
            ("云", "", ["cloud"], "clouds", "right"),
            ("小心", "", ["careful", "to be careful"], "small heart", "wrong"),
        ],
        "sentences": [
            ("我的邻居昨天晚上把钥匙丢了。", "My neighbour lost the key last night.",
             ["邻居", "丢"], FOUND, ["right", "wrong"]),
            ("孩子们在房子后面的花园里玩。", "The children are playing in the garden behind the house.",
             ["花园", "后面"], YARD, ["right", "right"]),
            ("她等公共汽车已经等了一个小时了。", "She has been waiting for the bus for an hour.",
             ["等", "小时"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "ja": {
        "typed": [
            ("家", "いえ", ["house", "home"], "a building where people live", "right"),
            ("速い", "はやい", ["fast", "quick"], "speedy", "right"),
            ("鍵", "かぎ", ["key"], "kee", "right"),
            ("馬", "うま", ["horse"], "animal", "partial"),
            ("椅子", "いす", ["chair"], "table", "wrong"),
            ("橋", "はし", ["bridge"], "chopsticks", "wrong"),
            ("忘れる", "わすれる", ["to forget"], "forgetting", "right"),
            ("兄", "あに", ["older brother"], "sister", "wrong"),
            ("雲", "くも", ["cloud"], "clouds", "right"),
            ("雨", "あめ", ["rain"], "candy", "wrong"),
        ],
        "sentences": [
            ("隣の人が昨日の夜、鍵をなくしました。", "My neighbour lost the key last night.",
             ["隣", "なくしました"], FOUND, ["right", "wrong"]),
            ("子供たちは家の後ろの庭で遊んでいます。", "The children are playing in the garden behind the house.",
             ["庭", "後ろ"], YARD, ["right", "right"]),
            ("彼女は一時間もバスを待っています。", "She has been waiting for the bus for an hour.",
             ["待っています", "一時間"], LOOKING, ["wrong", "wrong"]),
        ],
    },
    "ko": {
        "typed": [
            ("집", "", ["house", "home"], "a building where people live", "right"),
            ("빠르다", "", ["to be fast", "quick"], "speedy", "right"),
            ("열쇠", "", ["key"], "kee", "right"),
            ("말", "", ["horse"], "animal", "partial"),
            ("의자", "", ["chair"], "table", "wrong"),
            ("눈", "", ["eye"], "snow", "right"),
            ("잊다", "", ["to forget"], "forgetting", "right"),
            ("형", "", ["older brother"], "sister", "wrong"),
            ("구름", "", ["cloud"], "clouds", "right"),
            ("다리", "", ["leg", "bridge"], "chopsticks", "wrong"),
        ],
        "sentences": [
            ("제 이웃이 어젯밤에 열쇠를 잃어버렸어요.", "My neighbour lost the key last night.",
             ["이웃", "잃어버렸어요"], FOUND, ["right", "wrong"]),
            ("아이들이 집 뒤에 있는 정원에서 놀고 있어요.", "The children are playing in the garden behind the house.",
             ["정원", "뒤"], YARD, ["right", "right"]),
            ("그녀는 한 시간 동안 버스를 기다리고 있어요.", "She has been waiting for the bus for an hour.",
             ["기다리고", "시간"], LOOKING, ["wrong", "wrong"]),
        ],
    },
}


def verdict_count(lang: str) -> int:
    cases = CASES[lang]
    return len(cases["typed"]) + sum(len(s[2]) for s in cases["sentences"])
