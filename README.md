# Monitor terminów Lux Med — rozszerzenie Chrome

Rozszerzenie monitoruje otwartą przez użytkownika stronę Lux Med z wynikami
wyszukiwania terminów. Jeśli znajdzie `.no-terms-message` wewnątrz
`app-no-terms-info`, oznacza, że terminów brak. Jeśli wykryje stronę wyboru
terminu bez tego elementu, odtwarza krótki sygnał dźwiękowy. Rozszerzenie nie
loguje użytkownika ani nie rezerwuje wizyt.

## Instalacja

1. Otwórz `chrome://extensions` w Chrome.
2. Włącz **Tryb dewelopera**.
3. Wybierz **Załaduj rozpakowane** i wskaż katalog tego projektu.
4. Zaloguj się do Lux Med i otwórz formularz wyszukiwania, w którym widoczne
   jest pole **Dowolny lekarz**.
5. Kliknij ikonę rozszerzenia. Opcjonalnie zaznacz **Wybierz lekarzy**,
   poczekaj na rozwinięcie listy i wybierz jednego lub kilku lekarzy.
6. Kliknij **Zastosuj i włącz monitor**. Rozszerzenie rozpozna bieżący etap,
   wznowi właściwe działanie i będzie monitorować wyniki.

Wybór lekarzy jest zachowywany między uruchomieniami rozszerzenia. Po wykryciu
braku terminów monitor czeka minutę, odświeża stronę i wznawia wyszukiwanie
ostatniej usługi z zapisanymi filtrami lekarzy. Jeśli nie rozpozna etapu lub
krok się nie powiedzie, pokaże błąd i ponowi sprawdzanie co minutę. Monitor
kończy się po wykryciu terminu albo po ręcznym zatrzymaniu. Po wykryciu
dostępności odtwarza sygnał i zatrzymuje automatyczne odświeżanie. Kartę można
pozostawić w tle. Przy automatycznym odświeżeniu rozszerzenie jednorazowo pomija
ostrzeżenie `beforeunload`; ręczna nawigacja nadal zachowuje ostrzeżenia strony.

Opcjonalnie w popupie można włączyć **Otwórz szkic e-mail po wykryciu terminu**
i podać adres odbiorcy. Po wykryciu dostępności rozszerzenie otwiera w domyślnym
programie pocztowym przygotowany szkic z linkiem do wyników. Wiadomość nie jest
wysyłana automatycznie — trzeba ją zatwierdzić w programie pocztowym. Aby
wysyłać e-maile bez potwierdzenia, potrzebny jest backend z usługą pocztową;
klucza API nie należy umieszczać w rozszerzeniu.

## Struktura kodu

- `scripts/background.js` obsługuje zdarzenia Chrome i koordynuje monitorowanie.
- `scripts/monitor-machine.js` definiuje stany monitora oraz przejścia
  wywoływane zdarzeniami.
- `scripts/monitor-store.js` przechowuje stan monitora i ustawienia lekarzy.
- `scripts/detector.js` rozpoznaje stronę i stan wyników wyszukiwania.
- `scripts/doctor-filter.js` pobiera listę lekarzy i ustawia ich filtry.
- `scripts/content.js` koordynuje działania na stronie i raportuje jej stan.

`monitor-machine.js` klasyfikuje sygnały strony i obsługuje przejścia stanów.
`content.js` utrzymuje osobne fazy operacji DOM, takie jak wybór usługi i
wysyłanie formularza. Wywołania Chrome i DOM pozostają efektami orkiestracji,
a popup korzysta ze wspólnych stałych statusów.

## Wykrywanie terminów

Monitor odświeża kartę tylko po rozpoznaniu strony wyników wyszukiwania.
Rozpoznanie opiera się na elemencie `app-no-terms-info .no-terms-message`,
tekście dotyczącym wyboru terminu lub adresie strony. Weryfikacja
dostępności wyników rozpoczyna się po wykryciu `div.card-body span` z tekstem
`x` lub `-`; nie ma dodatkowego sekundowego oczekiwania przed sprawdzeniem
komunikatu o braku terminów. Jeśli Lux Med zmieni strukturę strony lub
komunikat, może być konieczna aktualizacja reguł w `scripts/detector.js`. Po
kliknięciu przycisku startu na formularzu rozszerzenie stosuje zapisane filtry
lekarzy i rozpoczyna wyszukiwanie, bez ponownego wybierania usługi. Po
automatycznym odświeżeniu przywraca ostatnią usługę, jeśli jest widoczna.
Monitor pozostaje w stanie oczekiwania, aż strona wyników będzie gotowa.
Przycisk `button[type="submit"].btn-search` klika od razu, jeśli jest aktywny;
jeśli jest wyłączony, sprawdza go ponownie co sekundę i klika po uaktywnieniu.

Monitor działa tylko w domenie `luxmed.pl` i jej subdomenach.