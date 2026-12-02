import csv
import json
import io
import urllib.request

# URL for Brazil airports from OurAirports
URL = "https://ourairports.com/countries/BR/airports.csv"
OUTPUT_FILE = "cloudflare/public/airports.json"

def main():
    print(f"Downloading data from {URL}...")
    try:
        with urllib.request.urlopen(URL) as response:
            csv_content = response.read().decode('utf-8')
    except Exception as e:
        print(f"Error downloading data: {e}")
        return

    print("Processing CSV data...")
    airports = []
    
    # Parse CSV
    # dict reader allows access by column name
    reader = csv.DictReader(io.StringIO(csv_content))
    
    count_total = 0
    count_kept = 0
    
    for row in reader:
        count_total += 1
        iata = row.get("iata_code", "").strip()
        
        # Filter: iata_code must not be empty
        if not iata:
            continue
            
        # Select specific columns with exact names requested
        airport_data = {
            "name": row.get("name"),
            "city": row.get("municipality", "").strip(),
            "lat": float(row.get("latitude_deg", 0)),
            "lon": float(row.get("longitude_deg", 0)),
            "gps_code": row.get("gps_code") or row.get("ident"), # fallback to ident if gps_code is missing
            "iata_code": iata
        }
        
        airports.append(airport_data)
        count_kept += 1

    # Sort by IATA code for consistency
    airports.sort(key=lambda x: x["iata_code"])

    print(f"Processed {count_total} airports, kept {count_kept} with IATA codes.")
    
    print(f"Saving to {OUTPUT_FILE}...")
    try:
        with open(OUTPUT_FILE, "w", encoding="utf-8") as f:
            json.dump(airports, f, ensure_ascii=False)
        print("Done!")
    except Exception as e:
        print(f"Error saving file: {e}")

if __name__ == "__main__":
    main()
